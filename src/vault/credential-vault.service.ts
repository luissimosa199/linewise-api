import {
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';

export interface EncryptedSecretEnvelope {
  keyVersion: number;
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
}

export interface StoredCredentialRecord<TPayload = Record<string, unknown>> {
  id: string;
  user_email: string;
  provider: string;
  scopes: string[];
  key_version: number;
  expires_at: string | null;
  payload: TPayload;
}

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;

function normalizeIdentityPart(value: string): string {
  return value.trim().toLowerCase();
}

export function buildVaultAad(userEmail: string, provider: string): Buffer {
  return Buffer.from(
    `${normalizeIdentityPart(userEmail)}:${normalizeIdentityPart(provider)}`,
    'utf8',
  );
}

export function parseVaultKey(rawKey: string | undefined): Buffer {
  const value = (rawKey ?? '').trim();
  if (!value) {
    throw new InternalServerErrorException(
      'Credential vault encryption key is not configured.',
    );
  }
  const key = /^[0-9a-f]{64}$/i.test(value)
    ? Buffer.from(value, 'hex')
    : Buffer.from(value, 'base64');
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new InternalServerErrorException(
      'Credential vault encryption key must be 32 bytes.',
    );
  }
  return key;
}

@Injectable()
export class CredentialVaultService {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  getActiveKeyVersion(): number {
    const raw = process.env.VAULT_ACTIVE_KEY_VERSION;
    if (!raw || !raw.trim()) return 1;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new InternalServerErrorException(
        'Invalid VAULT_ACTIVE_KEY_VERSION configuration.',
      );
    }
    return parsed;
  }

  private getKeyForVersion(version: number): Buffer {
    return parseVaultKey(process.env[`VAULT_ENCRYPTION_KEY_V${version}`]);
  }

  encrypt(
    userEmail: string,
    provider: string,
    plaintext: string,
    keyVersion = this.getActiveKeyVersion(),
  ): EncryptedSecretEnvelope {
    const key = this.getKeyForVersion(keyVersion);
    const iv = randomBytes(IV_LENGTH_BYTES);
    const aad = buildVaultAad(userEmail, provider);
    const cipher = createCipheriv(AES_ALGORITHM, key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return { keyVersion, iv, authTag, ciphertext };
  }

  decrypt(
    userEmail: string,
    provider: string,
    envelope: EncryptedSecretEnvelope,
  ): string {
    const key = this.getKeyForVersion(envelope.keyVersion);
    const aad = buildVaultAad(userEmail, provider);
    try {
      const decipher = createDecipheriv(AES_ALGORITHM, key, envelope.iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(envelope.authTag);
      const plaintext = Buffer.concat([
        decipher.update(envelope.ciphertext),
        decipher.final(),
      ]);
      return plaintext.toString('utf8');
    } catch {
      throw new UnauthorizedException('Unable to decrypt stored credentials.');
    }
  }

  async storeCredential(params: {
    userEmail: string;
    provider: string;
    payload: Record<string, unknown>;
    scopes?: string[];
    expiresAt?: Date | string | null;
  }): Promise<{
    user_email: string;
    provider: string;
    scopes: string[];
    key_version: number;
    expires_at: string | null;
  }> {
    const userEmail = normalizeIdentityPart(params.userEmail);
    const provider = normalizeIdentityPart(params.provider);
    const scopes = Array.isArray(params.scopes) ? params.scopes : [];
    const expiresAt = params.expiresAt ? new Date(params.expiresAt) : null;
    const envelope = this.encrypt(
      userEmail,
      provider,
      JSON.stringify(params.payload),
    );

    await this.database.query(
      `INSERT INTO integration_credentials
        (user_email, provider, scopes, key_version, iv, auth_tag, ciphertext, expires_at, updated_at)
       VALUES ($1, $2, $3::text[], $4, $5, $6, $7, $8, now())
       ON CONFLICT (user_email, provider) DO UPDATE
         SET scopes = EXCLUDED.scopes,
             key_version = EXCLUDED.key_version,
             iv = EXCLUDED.iv,
             auth_tag = EXCLUDED.auth_tag,
             ciphertext = EXCLUDED.ciphertext,
             expires_at = EXCLUDED.expires_at,
             updated_at = now()`,
      [
        userEmail,
        provider,
        scopes,
        envelope.keyVersion,
        envelope.iv,
        envelope.authTag,
        envelope.ciphertext,
        expiresAt,
      ],
    );

    return {
      user_email: userEmail,
      provider,
      scopes,
      key_version: envelope.keyVersion,
      expires_at: expiresAt ? expiresAt.toISOString() : null,
    };
  }

  async getCredential<TPayload = Record<string, unknown>>(
    userEmail: string,
    provider: string,
  ): Promise<StoredCredentialRecord<TPayload> | null> {
    const normEmail = normalizeIdentityPart(userEmail);
    const normProvider = normalizeIdentityPart(provider);
    const [row] = await this.database.query<
      Array<{
        id: string;
        user_email: string;
        provider: string;
        scopes: string[] | null;
        key_version: number;
        iv: Buffer;
        auth_tag: Buffer;
        ciphertext: Buffer;
        expires_at: Date | string | null;
      }>
    >(
      `SELECT id, user_email, provider, scopes, key_version, iv, auth_tag, ciphertext, expires_at
       FROM integration_credentials
       WHERE user_email = $1 AND provider = $2`,
      [normEmail, normProvider],
    );
    if (!row) return null;

    const decrypted = this.decrypt(normEmail, normProvider, {
      keyVersion: Number(row.key_version),
      iv: Buffer.isBuffer(row.iv) ? row.iv : Buffer.from(row.iv),
      authTag: Buffer.isBuffer(row.auth_tag)
        ? row.auth_tag
        : Buffer.from(row.auth_tag),
      ciphertext: Buffer.isBuffer(row.ciphertext)
        ? row.ciphertext
        : Buffer.from(row.ciphertext),
    });

    let payload: TPayload;
    try {
      payload = JSON.parse(decrypted) as TPayload;
    } catch {
      throw new InternalServerErrorException(
        'Stored credential payload is malformed.',
      );
    }

    return {
      id: row.id,
      user_email: row.user_email,
      provider: row.provider,
      scopes: Array.isArray(row.scopes) ? row.scopes : [],
      key_version: Number(row.key_version),
      expires_at: row.expires_at
        ? new Date(row.expires_at).toISOString()
        : null,
      payload,
    };
  }

  async deleteCredential(
    userEmail: string,
    provider: string,
  ): Promise<{ deleted: boolean }> {
    const result = await this.database.query<Array<{ id: string }>>(
      `DELETE FROM integration_credentials
       WHERE user_email = $1 AND provider = $2
       RETURNING id`,
      [normalizeIdentityPart(userEmail), normalizeIdentityPart(provider)],
    );
    return { deleted: result.length > 0 };
  }

  async reencryptToActiveVersion(
    userEmail: string,
    provider: string,
  ): Promise<{ rotated: boolean; key_version: number }> {
    const activeVersion = this.getActiveKeyVersion();
    const current = await this.getCredential(userEmail, provider);
    if (!current) {
      return { rotated: false, key_version: activeVersion };
    }
    if (current.key_version === activeVersion) {
      return { rotated: false, key_version: activeVersion };
    }
    await this.storeCredential({
      userEmail: current.user_email,
      provider: current.provider,
      payload: current.payload,
      scopes: current.scopes,
      expiresAt: current.expires_at,
    });
    return { rotated: true, key_version: activeVersion };
  }
}
