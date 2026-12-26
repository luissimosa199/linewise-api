import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { CredentialVaultService } from './credential-vault.service';

describe('CredentialVaultService', () => {
  const originalEnv = { ...process.env };
  const keyV1 = randomBytes(32).toString('base64');
  const keyV2 = randomBytes(32).toString('hex');

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      VAULT_ENCRYPTION_KEY_V1: keyV1,
      VAULT_ENCRYPTION_KEY_V2: keyV2,
      VAULT_ACTIVE_KEY_VERSION: '1',
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('encrypts and decrypts payloads round-trip with AES-256-GCM', () => {
    const vault = new CredentialVaultService({} as DataSource);
    const secret = JSON.stringify({
      access_token: 'ya29.secret-access-token',
      refresh_token: '1//secret-refresh-token',
    });

    const envelope = vault.encrypt('Owner@Example.com', 'google', secret);
    expect(envelope.keyVersion).toBe(1);
    expect(envelope.iv).toHaveLength(12);
    expect(envelope.authTag).toHaveLength(16);
    expect(envelope.ciphertext.toString('utf8')).not.toContain('ya29.secret');

    const decrypted = vault.decrypt('owner@example.com', 'google', envelope);
    expect(decrypted).toBe(secret);
  });

  it('rejects tampered ciphertext, authTag, or mismatched AAD without leaking secret data', () => {
    const vault = new CredentialVaultService({} as DataSource);
    const secret = 'super-sensitive-oauth-token-value';
    const envelope = vault.encrypt('user@example.com', 'google', secret);

    const badCiphertext = Buffer.from(envelope.ciphertext);
    badCiphertext[0] ^= 0xff;
    expect(() =>
      vault.decrypt('user@example.com', 'google', {
        ...envelope,
        ciphertext: badCiphertext,
      }),
    ).toThrow(UnauthorizedException);

    const badTag = Buffer.from(envelope.authTag);
    badTag[0] ^= 0x01;
    expect(() =>
      vault.decrypt('user@example.com', 'google', {
        ...envelope,
        authTag: badTag,
      }),
    ).toThrow(UnauthorizedException);

    expect(() =>
      vault.decrypt('attacker@example.com', 'google', envelope),
    ).toThrow(UnauthorizedException);
    expect(() => vault.decrypt('user@example.com', 'github', envelope)).toThrow(
      UnauthorizedException,
    );

    try {
      vault.decrypt('attacker@example.com', 'google', envelope);
    } catch (err) {
      expect(String(err)).not.toContain(secret);
      expect(String(err)).not.toContain(keyV1);
    }
  });

  it('decrypts records encrypted under older key versions and re-encrypts on rotation', async () => {
    const rows = new Map<string, any>();
    const query = jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO integration_credentials')) {
        rows.set(`${params[0]}:${params[1]}`, {
          id: 'cred-1',
          user_email: params[0],
          provider: params[1],
          scopes: params[2],
          key_version: params[3],
          iv: params[4],
          auth_tag: params[5],
          ciphertext: params[6],
          expires_at: params[7],
        });
        return [];
      }
      if (sql.includes('SELECT id, user_email, provider')) {
        const hit = rows.get(`${params[0]}:${params[1]}`);
        return hit ? [hit] : [];
      }
      if (sql.includes('DELETE FROM integration_credentials')) {
        const key = `${params[0]}:${params[1]}`;
        const existed = rows.delete(key);
        return existed ? [{ id: 'cred-1' }] : [];
      }
      return [];
    });

    const vault = new CredentialVaultService({
      query,
    } as unknown as DataSource);

    await vault.storeCredential({
      userEmail: 'owner@example.com',
      provider: 'google',
      payload: { access_token: 'v1-token', refresh_token: 'v1-refresh' },
      scopes: ['openid', 'email', 'https://www.googleapis.com/auth/drive.file'],
    });
    expect(rows.get('owner@example.com:google').key_version).toBe(1);

    // Rotate active key version to v2 (hex format)
    process.env.VAULT_ACTIVE_KEY_VERSION = '2';
    const loadedBefore = await vault.getCredential<{
      access_token: string;
      refresh_token: string;
    }>('owner@example.com', 'google');
    expect(loadedBefore?.key_version).toBe(1);
    expect(loadedBefore?.payload.access_token).toBe('v1-token');

    const rotated = await vault.reencryptToActiveVersion(
      'owner@example.com',
      'google',
    );
    expect(rotated).toEqual({ rotated: true, key_version: 2 });
    expect(rows.get('owner@example.com:google').key_version).toBe(2);

    const deleted = await vault.deleteCredential('owner@example.com', 'google');
    expect(deleted).toEqual({ deleted: true });
    expect(await vault.getCredential('owner@example.com', 'google')).toBeNull();
  });

  it('fails cleanly when encryption key is missing or wrong length', () => {
    delete process.env.VAULT_ENCRYPTION_KEY_V1;
    const vault = new CredentialVaultService({} as DataSource);
    expect(() => vault.encrypt('a@b.com', 'google', 'tok')).toThrow(
      InternalServerErrorException,
    );

    process.env.VAULT_ENCRYPTION_KEY_V1 =
      Buffer.from('too-short').toString('base64');
    expect(() => vault.encrypt('a@b.com', 'google', 'tok')).toThrow(
      InternalServerErrorException,
    );
  });
});
