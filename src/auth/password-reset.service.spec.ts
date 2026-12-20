import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import {
  hashResetToken,
  PasswordResetService,
  type PasswordResetEmailPayload,
  type PasswordResetMailer,
} from './password-reset.service';

type UserRow = { email: string; password: string };
type TokenRow = {
  id: string;
  user_email: string;
  token_hash: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
};

function createFakeDb(initialUsers: UserRow[] = []) {
  const users: UserRow[] = [...initialUsers];
  const tokens: TokenRow[] = [];
  let seq = 0;

  const query = jest.fn(async (sql: string, params: any[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (
      normalized.startsWith(
        'SELECT email FROM users WHERE LOWER(email) = LOWER($1)',
      )
    ) {
      const target = String(params[0]).toLowerCase();
      return users
        .filter((u) => u.email.toLowerCase() === target)
        .slice(0, 1)
        .map((u) => ({ email: u.email }));
    }

    if (normalized.includes('COUNT(*)::int AS recent_count')) {
      const [userEmail, minutes] = params;
      const cutoff = Date.now() - Number(minutes) * 60 * 1000;
      const count = tokens.filter(
        (t) => t.user_email === userEmail && t.created_at.getTime() > cutoff,
      ).length;
      return [{ recent_count: count }];
    }

    if (
      normalized.startsWith(
        'UPDATE password_reset_tokens SET used_at = now() WHERE user_email = $1 AND used_at IS NULL',
      )
    ) {
      const [userEmail] = params;
      const now = new Date();
      for (const t of tokens) {
        if (t.user_email === userEmail && t.used_at === null) {
          t.used_at = now;
        }
      }
      return [];
    }

    if (normalized.startsWith('INSERT INTO password_reset_tokens')) {
      const [userEmail, tokenHash, expiresAt] = params;
      tokens.push({
        id: `tok_${++seq}`,
        user_email: userEmail,
        token_hash: tokenHash,
        expires_at: new Date(expiresAt),
        used_at: null,
        created_at: new Date(),
      });
      return [];
    }

    if (
      normalized.startsWith(
        'SELECT id, user_email, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1 FOR UPDATE',
      )
    ) {
      const [tokenHash] = params;
      return tokens.filter((t) => t.token_hash === tokenHash);
    }

    if (
      normalized.startsWith('UPDATE users SET password = $1 WHERE email = $2')
    ) {
      const [passwordHash, email] = params;
      const found = users.find((u) => u.email === email);
      if (found) found.password = passwordHash;
      return [];
    }

    throw new Error(`Unhandled SQL in password reset fake DB: ${normalized}`);
  });

  const transaction = jest.fn(
    async (fn: (manager: { query: typeof query }) => any) => fn({ query }),
  );

  return { query, transaction, users, tokens };
}

describe('PasswordResetService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      APP_BASE_URL: 'https://example.test/',
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('stores only a hashed token and sends a reset link for an existing user, while silently succeeding for unknown emails', async () => {
    const db = createFakeDb([
      { email: 'Luis@Example.com', password: 'old-password-hash' },
    ]);
    const sent: PasswordResetEmailPayload[] = [];
    const mailer: PasswordResetMailer = {
      sendPasswordReset: jest.fn(async (payload) => {
        sent.push(payload);
      }),
    };
    const service = new PasswordResetService(db as any, mailer);

    const unknown = await service.requestPasswordReset(
      'nobody@example.com',
      'en',
    );
    expect(unknown).toEqual({ ok: true });
    expect(sent).toHaveLength(0);
    expect(db.tokens).toHaveLength(0);

    const res = await service.requestPasswordReset('luis@example.com', 'es');
    expect(res).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('Luis@Example.com');
    expect(sent[0].locale).toBe('es');
    expect(sent[0].resetUrl).toMatch(
      /^https:\/\/example\.test\/reset-password\?token=/,
    );

    const rawToken = new URL(sent[0].resetUrl).searchParams.get('token')!;
    expect(rawToken.length).toBeGreaterThanOrEqual(32);
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0].token_hash).toBe(hashResetToken(rawToken));
    expect(db.tokens[0].token_hash).not.toBe(rawToken);
  });

  it('invalidates prior unused tokens and rate-limits after 3 requests in 15 minutes', async () => {
    const db = createFakeDb([{ email: 'owner@acme.com', password: 'old' }]);
    const sent: PasswordResetEmailPayload[] = [];
    const mailer: PasswordResetMailer = {
      sendPasswordReset: jest.fn(async (payload) => {
        sent.push(payload);
      }),
    };
    const service = new PasswordResetService(db as any, mailer);

    await service.requestPasswordReset('owner@acme.com');
    await service.requestPasswordReset('owner@acme.com');
    await service.requestPasswordReset('owner@acme.com');
    const fourth = await service.requestPasswordReset('owner@acme.com');

    expect(fourth).toEqual({ ok: true });
    expect(sent).toHaveLength(3);
    expect(db.tokens).toHaveLength(3);
    expect(db.tokens[0].used_at).not.toBeNull();
    expect(db.tokens[1].used_at).not.toBeNull();
    expect(db.tokens[2].used_at).toBeNull();
  });

  it('resets password with bcrypt, consumes the token, and rejects replay, expired, invalid, or short passwords', async () => {
    const db = createFakeDb([{ email: 'owner@acme.com', password: 'old' }]);
    const sent: PasswordResetEmailPayload[] = [];
    const mailer: PasswordResetMailer = {
      sendPasswordReset: jest.fn(async (payload) => {
        sent.push(payload);
      }),
    };
    const service = new PasswordResetService(db as any, mailer);

    await service.requestPasswordReset('owner@acme.com');
    const rawToken = new URL(sent[0].resetUrl).searchParams.get('token')!;

    await expect(service.resetPassword(rawToken, '12345')).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.resetPassword('tampered-token', 'newpass123'),
    ).rejects.toThrow(BadRequestException);

    const ok = await service.resetPassword(rawToken, 'newpass123');
    expect(ok).toEqual({ ok: true });
    expect(await bcrypt.compare('newpass123', db.users[0].password)).toBe(true);
    expect(db.tokens[0].used_at).not.toBeNull();

    // Replay must fail
    await expect(
      service.resetPassword(rawToken, 'anotherpass'),
    ).rejects.toThrow(BadRequestException);

    // Expired token must fail
    await service.requestPasswordReset('owner@acme.com');
    const secondToken = new URL(sent[1].resetUrl).searchParams.get('token')!;
    db.tokens[1].expires_at = new Date(Date.now() - 1000);
    await expect(
      service.resetPassword(secondToken, 'validpass123'),
    ).rejects.toThrow(BadRequestException);
  });
});
