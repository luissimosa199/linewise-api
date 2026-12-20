import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import { Resend } from 'resend';
import { DataSource } from 'typeorm';

export interface PasswordResetEmailPayload {
  to: string;
  resetUrl: string;
  locale: 'en' | 'es';
  expiresMinutes: number;
}

export interface PasswordResetMailer {
  sendPasswordReset(payload: PasswordResetEmailPayload): Promise<void>;
}

const RESET_TOKEN_TTL_MINUTES = 30;
const RATE_LIMIT_WINDOW_MINUTES = 15;
const RATE_LIMIT_MAX_REQUESTS = 3;
const MIN_PASSWORD_LENGTH = 6;
const BCRYPT_SALT_ROUNDS = 10;

export function hashResetToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function buildResetEmailContent(payload: PasswordResetEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const { resetUrl, locale, expiresMinutes } = payload;
  if (locale === 'es') {
    return {
      subject: 'Restablece tu contraseña de LineWise',
      text: [
        'Recibimos una solicitud para restablecer tu contraseña de LineWise.',
        '',
        `Abre este enlace para elegir una nueva contraseña (vence en ${expiresMinutes} minutos):`,
        resetUrl,
        '',
        'Si no solicitaste este cambio, puedes ignorar este correo.',
      ].join('\n'),
      html: `
        <div style="font-family:Inter,system-ui,-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a;">
          <h2 style="margin:0 0 12px;font-size:20px;">Restablece tu contraseña</h2>
          <p style="margin:0 0 20px;line-height:1.5;color:#475569;">
            Recibimos una solicitud para cambiar la contraseña de tu cuenta de LineWise.
            Este enlace vence en ${expiresMinutes} minutos.
          </p>
          <p style="margin:0 0 24px;">
            <a href="${resetUrl}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;">
              Crear nueva contraseña
            </a>
          </p>
          <p style="margin:0;font-size:12px;color:#64748b;">
            Si no solicitaste este cambio, puedes ignorar este correo con seguridad.
          </p>
        </div>
      `,
    };
  }

  return {
    subject: 'Reset your LineWise password',
    text: [
      'We received a request to reset your LineWise password.',
      '',
      `Open this link to choose a new password (expires in ${expiresMinutes} minutes):`,
      resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n'),
    html: `
      <div style="font-family:Inter,system-ui,-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a;">
        <h2 style="margin:0 0 12px;font-size:20px;">Reset your password</h2>
        <p style="margin:0 0 20px;line-height:1.5;color:#475569;">
          We received a request to reset the password for your LineWise account.
          This link expires in ${expiresMinutes} minutes.
        </p>
        <p style="margin:0 0 24px;">
          <a href="${resetUrl}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;">
            Reset password
          </a>
        </p>
        <p style="margin:0;font-size:12px;color:#64748b;">
          If you did not request this change, you can safely ignore this email.
        </p>
      </div>
    `,
  };
}

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);
  private readonly mailer: PasswordResetMailer;

  constructor(
    @InjectDataSource() private readonly database: DataSource,
    @Optional() mailer?: PasswordResetMailer,
  ) {
    this.mailer = mailer ?? this.createDefaultResendMailer();
  }

  private createDefaultResendMailer(): PasswordResetMailer {
    return {
      sendPasswordReset: async (payload) => {
        const apiKey = (process.env.RESEND_API_KEY || '').trim();
        if (!apiKey) {
          throw new Error('RESEND_API_KEY is not configured.');
        }
        const from = (
          process.env.RESEND_FROM_EMAIL || 'LineWise <onboarding@resend.dev>'
        ).trim();
        const resend = new Resend(apiKey);
        const content = buildResetEmailContent(payload);
        const result = await resend.emails.send({
          from,
          to: [payload.to],
          subject: content.subject,
          html: content.html,
          text: content.text,
        });
        if (result.error) {
          throw new Error(
            result.error.message || 'Resend failed to send reset email.',
          );
        }
      },
    };
  }

  private getAppBaseUrl(): string {
    return (process.env.APP_BASE_URL || 'http://localhost:3000')
      .trim()
      .replace(/\/+$/, '');
  }

  async requestPasswordReset(
    rawEmail: string,
    locale?: string,
  ): Promise<{ ok: true }> {
    const normalizedInput = typeof rawEmail === 'string' ? rawEmail.trim() : '';
    if (!normalizedInput || !normalizedInput.includes('@')) {
      return { ok: true };
    }

    const users = await this.database.query<{ email: string }[]>(
      `SELECT email FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [normalizedInput],
    );
    if (!users.length) {
      return { ok: true };
    }

    const userEmail = users[0].email;

    const rateRows = await this.database.query<{ recent_count: number }[]>(
      `SELECT COUNT(*)::int AS recent_count
       FROM password_reset_tokens
       WHERE user_email = $1
         AND created_at > now() - ($2 * interval '1 minute')`,
      [userEmail, RATE_LIMIT_WINDOW_MINUTES],
    );
    const recentCount = Number(rateRows[0]?.recent_count ?? 0);
    if (recentCount >= RATE_LIMIT_MAX_REQUESTS) {
      return { ok: true };
    }

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashResetToken(rawToken);
    const expiresAt = new Date(
      Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000,
    );

    await this.database.query(
      `UPDATE password_reset_tokens
       SET used_at = now()
       WHERE user_email = $1 AND used_at IS NULL`,
      [userEmail],
    );

    await this.database.query(
      `INSERT INTO password_reset_tokens (user_email, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [userEmail, tokenHash, expiresAt],
    );

    const resetUrl = `${this.getAppBaseUrl()}/reset-password?token=${encodeURIComponent(
      rawToken,
    )}`;
    const normalizedLocale: 'en' | 'es' = locale === 'es' ? 'es' : 'en';

    try {
      await this.mailer.sendPasswordReset({
        to: userEmail,
        resetUrl,
        locale: normalizedLocale,
        expiresMinutes: RESET_TOKEN_TTL_MINUTES,
      });
    } catch (error) {
      this.logger.error(
        `Failed to send password reset email: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      throw error;
    }

    return { ok: true };
  }

  async resetPassword(
    rawToken: string,
    newPassword: string,
  ): Promise<{ ok: true }> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      throw new BadRequestException('Invalid or expired reset link.');
    }
    if (
      typeof newPassword !== 'string' ||
      newPassword.length < MIN_PASSWORD_LENGTH
    ) {
      throw new BadRequestException(
        `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      );
    }

    const tokenHash = hashResetToken(token);

    await this.database.transaction(async (manager) => {
      const rows = await manager.query<
        {
          id: string;
          user_email: string;
          expires_at: Date | string;
          used_at: Date | string | null;
        }[]
      >(
        `SELECT id, user_email, expires_at, used_at
         FROM password_reset_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash],
      );

      const record = rows[0];
      if (
        !record ||
        record.used_at !== null ||
        new Date(record.expires_at).getTime() <= Date.now()
      ) {
        throw new BadRequestException('Invalid or expired reset link.');
      }

      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);

      await manager.query(`UPDATE users SET password = $1 WHERE email = $2`, [
        passwordHash,
        record.user_email,
      ]);

      await manager.query(
        `UPDATE password_reset_tokens
         SET used_at = now()
         WHERE user_email = $1 AND used_at IS NULL`,
        [record.user_email],
      );
    });

    return { ok: true };
  }
}
