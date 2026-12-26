import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { DataSource } from 'typeorm';
import type { UsersService } from '../../users/users.service';
import type { CredentialVaultService } from '../../vault/credential-vault.service';
import { OAuthController, parseCookieHeader } from './oauth.controller';
import {
  constantTimeEqualString,
  generatePkcePair,
  resolveOAuthProvider,
  signOAuthState,
  verifyOAuthState,
} from './oauth-providers';
import {
  hashRefreshToken,
  OAuthService,
  type OAuthHttpAdapter,
} from './oauth.service';

describe('oauth-providers helpers', () => {
  it('resolves supported providers and rejects unknown providers', () => {
    expect(resolveOAuthProvider('Google').defaultScopes).toEqual([
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/drive.file',
    ]);
    expect(resolveOAuthProvider('meta').id).toBe('meta');
    expect(resolveOAuthProvider('github').id).toBe('github');
    expect(() => resolveOAuthProvider('dropbox')).toThrow(BadRequestException);
  });

  it('generates valid S256 PKCE pairs', () => {
    const pkce = generatePkcePair();
    expect(pkce.method).toBe('S256');
    const recomputed = createHash('sha256')
      .update(pkce.codeVerifier, 'ascii')
      .digest('base64url');
    expect(pkce.codeChallenge).toBe(recomputed);
  });

  it('signs and verifies state and rejects tampered, wrong-provider, or expired tokens', () => {
    const secret = 'test-oauth-state-secret';
    const payload = {
      provider: 'google' as const,
      nonce: 'nonce-123',
      codeVerifier: 'verifier-abc',
      exp: Date.now() + 60_000,
    };
    const state = signOAuthState(payload, secret);

    expect(verifyOAuthState(state, secret, 'google')).toEqual(payload);
    expect(verifyOAuthState(state, secret, 'github')).toBeNull();
    expect(verifyOAuthState(state, 'wrong-secret', 'google')).toBeNull();

    const [body, sig] = state.split('.');
    const tamperedBody = Buffer.from(
      JSON.stringify({ ...payload, nonce: 'tampered' }),
      'utf8',
    ).toString('base64url');
    expect(
      verifyOAuthState(`${tamperedBody}.${sig}`, secret, 'google'),
    ).toBeNull();
    expect(verifyOAuthState(`${body}.bad_sig`, secret, 'google')).toBeNull();

    const expired = signOAuthState(
      { ...payload, exp: Date.now() - 1000 },
      secret,
    );
    expect(verifyOAuthState(expired, secret, 'google')).toBeNull();
  });

  it('compares strings in constant time safely', () => {
    expect(constantTimeEqualString('abc', 'abc')).toBe(true);
    expect(constantTimeEqualString('abc', 'abd')).toBe(false);
    expect(constantTimeEqualString('abc', 'ab')).toBe(false);
    expect(constantTimeEqualString(undefined, 'abc')).toBe(false);
  });
});

describe('OAuthService', () => {
  const redirectBase = 'http://localhost:3001/auth/oauth';
  const envMap: Record<string, string> = {
    OAUTH_STATE_SECRET: 'state-signing-secret-for-tests',
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret',
    GOOGLE_OAUTH_REDIRECT_URI: `${redirectBase}/google/callback`,
    META_OAUTH_CLIENT_ID: 'meta-client-id',
    META_OAUTH_CLIENT_SECRET: 'meta-client-secret',
    META_OAUTH_REDIRECT_URI: `${redirectBase}/meta/callback`,
    GITHUB_OAUTH_CLIENT_ID: 'github-client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'github-client-secret',
    GITHUB_OAUTH_REDIRECT_URI: `${redirectBase}/github/callback`,
  };

  function makeHarness(overrides?: {
    users?: Map<string, { id: string; email: string; name: string }>;
    httpAdapter?: Partial<OAuthHttpAdapter>;
  }) {
    const users = overrides?.users ?? new Map();
    const oauthAccounts: unknown[][] = [];
    const refreshRows = new Map<
      string,
      {
        id: string;
        family_id: string;
        user_email: string;
        token_hash: string;
        expires_at: Date;
        revoked_at: Date | null;
        replaced_by_id: string | null;
      }
    >();
    const transactionCommits: number[] = [];

    const runQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO oauth_accounts')) {
        oauthAccounts.push(params);
        return [];
      }
      if (sql.includes('INSERT INTO refresh_tokens')) {
        const [id, family_id, user_email, token_hash, expires_at] = params as [
          string,
          string,
          string,
          string,
          Date,
        ];
        refreshRows.set(token_hash, {
          id,
          family_id,
          user_email,
          token_hash,
          expires_at,
          revoked_at: null,
          replaced_by_id: null,
        });
        return [];
      }
      if (
        sql.includes(
          'SELECT id, family_id, user_email, expires_at, revoked_at, replaced_by_id',
        )
      ) {
        const hit = refreshRows.get(String(params[0]));
        return hit ? [hit] : [];
      }
      if (
        sql.includes('SELECT family_id FROM refresh_tokens WHERE token_hash')
      ) {
        const hit = refreshRows.get(String(params[0]));
        return hit ? [{ family_id: hit.family_id }] : [];
      }
      if (sql.includes('WHERE family_id = $1')) {
        const familyId = String(params[0]);
        for (const row of refreshRows.values()) {
          if (row.family_id === familyId && !row.revoked_at) {
            row.revoked_at = new Date();
          }
        }
        return [];
      }
      if (sql.includes('replaced_by_id = $2')) {
        const [id, nextId] = params as [string, string];
        for (const row of refreshRows.values()) {
          if (row.id === id) {
            row.revoked_at = new Date();
            row.replaced_by_id = nextId;
          }
        }
        return [];
      }
      if (sql.includes('SET revoked_at = now() WHERE id = $1')) {
        const [id] = params as [string];
        for (const row of refreshRows.values()) {
          if (row.id === id) {
            row.revoked_at = new Date();
          }
        }
        return [];
      }
      return [];
    });

    const database = {
      query: runQuery,
      transaction: jest.fn(
        async (
          cb: (manager: { query: typeof runQuery }) => Promise<unknown>,
        ) => {
          // Snapshot rows so throwing inside cb accurately simulates DB rollback.
          const snapshot = new Map(
            Array.from(refreshRows.entries()).map(([k, v]) => [k, { ...v }]),
          );
          try {
            const result = await cb({ query: runQuery });
            transactionCommits.push(1);
            return result;
          } catch (err) {
            refreshRows.clear();
            for (const [k, v] of snapshot.entries()) {
              refreshRows.set(k, v);
            }
            throw err;
          }
        },
      ),
    } as unknown as DataSource;

    const usersService = {
      findOne: jest.fn(async (email: string) => users.get(email)),
      createOne: jest.fn(
        async (dto: { email: string; name: string; password: string }) => {
          const created = {
            id: 'user-new-1',
            email: dto.email,
            name: dto.name,
          };
          users.set(dto.email, created);
          return { email: created.email, name: created.name };
        },
      ),
    } as unknown as UsersService;

    const jwtService = {
      sign: jest.fn(
        (payload: Record<string, unknown>, opts?: Record<string, unknown>) =>
          `jwt:${payload.username}:${payload.sub}:${
            opts?.expiresIn ?? 'default'
          }`,
      ),
    } as unknown as JwtService;

    const configService = {
      get: jest.fn((key: string) => envMap[key]),
    } as unknown as ConfigService;

    const vaultService = {
      storeCredential: jest.fn().mockResolvedValue({
        user_email: 'owner@example.com',
        provider: 'google',
        scopes: [],
        key_version: 1,
        expires_at: null,
      }),
    } as unknown as CredentialVaultService;

    const httpAdapter: OAuthHttpAdapter = {
      exchangeCode: jest.fn().mockResolvedValue({
        access_token: 'ya29.provider-access',
        refresh_token: '1//provider-refresh',
        expires_in: 3600,
        scope:
          'openid email profile https://www.googleapis.com/auth/drive.file',
        token_type: 'Bearer',
      }),
      fetchProfile: jest.fn().mockResolvedValue({
        id: 'google-sub-123',
        email: 'Owner@Example.com',
        emailVerified: true,
        name: 'Luis Simosa',
      }),
      ...overrides?.httpAdapter,
    };

    const service = new OAuthService(
      database,
      usersService,
      jwtService,
      configService,
      vaultService,
      httpAdapter,
    );

    return {
      service,
      users,
      usersService,
      jwtService,
      vaultService,
      httpAdapter,
      oauthAccounts,
      refreshRows,
      transactionCommits,
    };
  }

  it('builds Google OAuth URL with drive.file scope, offline access, PKCE S256, and signed state', () => {
    const { service } = makeHarness();
    const start = service.startAuth('google');
    const url = new URL(start.authUrl);

    expect(start.provider).toBe('google');
    expect(url.host).toBe('accounts.google.com');
    expect(url.pathname).toBe('/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('google-client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(
      envMap.GOOGLE_OAUTH_REDIRECT_URI,
    );
    expect(url.searchParams.get('scope')).toBe(
      'openid email profile https://www.googleapis.com/auth/drive.file',
    );
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe(start.state);
  });

  it('links an existing verified user, stores encrypted Google tokens in vault, and issues 1h JWT + refresh token', async () => {
    const existing = new Map([
      [
        'owner@example.com',
        { id: 'user-42', email: 'owner@example.com', name: 'Luis' },
      ],
    ]);
    const h = makeHarness({ users: existing });
    const start = h.service.startAuth('google');

    const session = await h.service.handleCallback({
      provider: 'google',
      code: 'auth-code-123',
      state: start.state,
      stateCookie: start.state,
    });

    expect(h.usersService.createOne).not.toHaveBeenCalled();
    expect(h.httpAdapter.exchangeCode).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'auth-code-123',
        clientId: 'google-client-id',
        redirectUri: envMap.GOOGLE_OAUTH_REDIRECT_URI,
      }),
    );
    expect(h.oauthAccounts).toEqual([
      ['owner@example.com', 'google', 'google-sub-123', 'owner@example.com'],
    ]);
    expect(h.vaultService.storeCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        userEmail: 'owner@example.com',
        provider: 'google',
        payload: {
          access_token: 'ya29.provider-access',
          refresh_token: '1//provider-refresh',
          token_type: 'Bearer',
        },
        scopes: [
          'openid',
          'email',
          'profile',
          'https://www.googleapis.com/auth/drive.file',
        ],
      }),
    );
    expect(session.access_token).toBe('jwt:owner@example.com:user-42:1h');
    expect(session.refresh_token).toMatch(/^lwr_/);
    expect(session.user).toEqual({
      id: 'user-42',
      email: 'owner@example.com',
      name: 'Luis',
    });
    expect(h.refreshRows.has(hashRefreshToken(session.refresh_token))).toBe(
      true,
    );
  });

  it('provisions a new user on verified email when no account exists yet', async () => {
    const h = makeHarness();
    const start = h.service.startAuth('github');

    const session = await h.service.handleCallback({
      provider: 'github',
      code: 'gh-code',
      state: start.state,
      stateCookie: start.state,
    });

    expect(h.usersService.createOne).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'owner@example.com',
        name: 'Luis Simosa',
      }),
    );
    expect(session.provider).toBe('github');
    expect(session.user.id).toBe('user-new-1');
  });

  it('rejects missing, mismatched, tampered, expired state, and unverified emails', async () => {
    const h = makeHarness({
      httpAdapter: {
        fetchProfile: jest.fn().mockResolvedValue({
          id: 'sub-1',
          email: 'unverified@example.com',
          emailVerified: false,
        }),
      },
    });
    const start = h.service.startAuth('google');

    await expect(
      h.service.handleCallback({
        provider: 'google',
        state: start.state,
        stateCookie: start.state,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      h.service.handleCallback({
        provider: 'google',
        code: 'c',
        state: start.state,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      h.service.handleCallback({
        provider: 'google',
        code: 'c',
        state: start.state,
        stateCookie: 'different-cookie',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      h.service.handleCallback({
        provider: 'meta',
        code: 'c',
        state: start.state,
        stateCookie: start.state,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const expiredState = signOAuthState(
      {
        provider: 'google',
        nonce: 'n',
        codeVerifier: 'v',
        exp: Date.now() - 5000,
      },
      envMap.OAUTH_STATE_SECRET,
    );
    await expect(
      h.service.handleCallback({
        provider: 'google',
        code: 'c',
        state: expiredState,
        stateCookie: expiredState,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      h.service.handleCallback({
        provider: 'google',
        code: 'c',
        state: start.state,
        stateCookie: start.state,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rotates refresh tokens, commits family revocation on reuse detection, and commits revocation on expiry', async () => {
    const h = makeHarness({
      users: new Map([
        [
          'owner@example.com',
          { id: 'u1', email: 'owner@example.com', name: 'Luis' },
        ],
      ]),
    });

    const initial = await h.service.issueRefreshToken('owner@example.com');
    const rotated = await h.service.rotateRefreshToken(initial.rawToken);

    expect(rotated.access_token).toBe('jwt:owner@example.com:u1:1h');
    expect(rotated.refresh_token).not.toBe(initial.rawToken);
    expect(
      h.refreshRows.get(hashRefreshToken(initial.rawToken))?.replaced_by_id,
    ).toBeTruthy();

    // Reuse detection: replaying initial token MUST commit revocation of the entire family.
    await expect(
      h.service.rotateRefreshToken(initial.rawToken),
    ).rejects.toThrow(/reuse detected/i);
    expect(h.transactionCommits.length).toBe(2);
    expect(
      h.refreshRows.get(hashRefreshToken(rotated.refresh_token))?.revoked_at,
    ).not.toBeNull();

    // Newly rotated token must now also be rejected because its family was revoked.
    await expect(
      h.service.rotateRefreshToken(rotated.refresh_token),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Expired token MUST commit its revoked_at update before throwing.
    const expired = await h.service.issueRefreshToken('owner@example.com');
    const expiredRow = h.refreshRows.get(hashRefreshToken(expired.rawToken))!;
    expiredRow.expires_at = new Date(Date.now() - 10_000);
    await expect(
      h.service.rotateRefreshToken(expired.rawToken),
    ).rejects.toThrow(/expired/i);
    expect(expiredRow.revoked_at).not.toBeNull();

    // Unknown token rejected cleanly.
    await expect(
      h.service.rotateRefreshToken('lwr_does_not_exist'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('revokes entire token family on logout', async () => {
    const h = makeHarness();
    const first = await h.service.issueRefreshToken('owner@example.com');
    const sibling = await h.service.issueRefreshToken(
      'owner@example.com',
      first.familyId,
    );

    await expect(h.service.revokeRefreshToken(first.rawToken)).resolves.toEqual(
      {
        ok: true,
      },
    );
    expect(
      h.refreshRows.get(hashRefreshToken(first.rawToken))?.revoked_at,
    ).not.toBeNull();
    expect(
      h.refreshRows.get(hashRefreshToken(sibling.rawToken))?.revoked_at,
    ).not.toBeNull();
    await expect(h.service.revokeRefreshToken(undefined)).resolves.toEqual({
      ok: true,
    });
  });
});

describe('OAuthController', () => {
  it('parses cookies safely including malformed percent-encoding', () => {
    expect(
      parseCookieHeader('a=1; lw_oauth_state=hello%20world', 'lw_oauth_state'),
    ).toBe('hello world');
    expect(
      parseCookieHeader('lw_oauth_state=%E0%A4%A', 'lw_oauth_state'),
    ).toBeUndefined();
    expect(parseCookieHeader(undefined, 'lw_oauth_state')).toBeUndefined();
  });

  it('sets cookies and omits refresh_token from browser-cookie responses', async () => {
    const fakeAuthUrl = 'http://localhost:3001/authorize?x=1';
    const oauth = {
      startAuth: jest.fn().mockReturnValue({
        provider: 'google',
        authUrl: fakeAuthUrl,
        state: 'signed-state',
        cookieMaxAgeMs: 600_000,
      }),
      handleCallback: jest.fn().mockResolvedValue({
        provider: 'google',
        access_token: 'jwt-access',
        refresh_token: 'lwr-refresh-1',
        user: { id: 'u1', email: 'owner@example.com', name: 'Luis' },
      }),
      rotateRefreshToken: jest.fn().mockResolvedValue({
        access_token: 'jwt-access-2',
        refresh_token: 'lwr-refresh-2',
        user_email: 'owner@example.com',
      }),
      revokeRefreshToken: jest.fn().mockResolvedValue({ ok: true }),
    } as unknown as OAuthService;

    const controller = new OAuthController(oauth);
    const makeRes = () =>
      ({
        cookie: jest.fn(),
        clearCookie: jest.fn(),
        json: jest.fn((v) => v),
        redirect: jest.fn((u) => u),
      }) as unknown as Response;

    const startRes = makeRes();
    controller.start('google', 'json', startRes);
    expect(startRes.cookie).toHaveBeenCalledWith(
      'lw_oauth_state',
      'signed-state',
      expect.objectContaining({
        httpOnly: true,
        sameSite: 'lax',
        path: '/auth/oauth',
      }),
    );
    expect(startRes.json).toHaveBeenCalledWith({
      authUrl: fakeAuthUrl,
      provider: 'google',
    });

    const cbRes = makeRes();
    const cbResult = await controller.callback(
      'google',
      'code-1',
      'signed-state',
      { headers: { cookie: 'lw_oauth_state=signed-state' } } as Request,
      cbRes,
    );
    expect(cbRes.clearCookie).toHaveBeenCalledWith('lw_oauth_state', {
      path: '/auth/oauth',
    });
    expect(cbRes.cookie).toHaveBeenCalledWith(
      'lw_refresh_token',
      'lwr-refresh-1',
      expect.objectContaining({ httpOnly: true, path: '/auth' }),
    );
    expect(cbResult).toEqual({
      provider: 'google',
      access_token: 'jwt-access',
      user: { id: 'u1', email: 'owner@example.com', name: 'Luis' },
    });

    // Cookie-based refresh does not echo refresh_token in JSON body
    const refCookieRes = makeRes();
    const refCookieOut = await controller.refresh(
      { headers: { cookie: 'lw_refresh_token=lwr-refresh-1' } } as Request,
      undefined,
      refCookieRes,
    );
    expect(refCookieOut).toEqual({ access_token: 'jwt-access-2' });

    // Body-based refresh echoes rotated refresh_token
    const refBodyRes = makeRes();
    const refBodyOut = await controller.refresh(
      { headers: {} } as Request,
      { refresh_token: 'lwr-refresh-1' },
      refBodyRes,
    );
    expect(refBodyOut).toEqual({
      access_token: 'jwt-access-2',
      refresh_token: 'lwr-refresh-2',
    });

    // Logout revokes family and clears cookie
    const logoutRes = makeRes();
    await expect(
      controller.logout(
        { headers: { cookie: 'lw_refresh_token=lwr-refresh-2' } } as Request,
        undefined,
        logoutRes,
      ),
    ).resolves.toEqual({ ok: true });
    expect(oauth.revokeRefreshToken).toHaveBeenCalledWith('lwr-refresh-2');
    expect(logoutRes.clearCookie).toHaveBeenCalledWith('lw_refresh_token', {
      path: '/auth',
    });
  });
});
