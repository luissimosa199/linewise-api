import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { UsersService } from '../../users/users.service';
import { CredentialVaultService } from '../../vault/credential-vault.service';
import {
  constantTimeEqualString,
  generatePkcePair,
  resolveOAuthProvider,
  signOAuthState,
  verifyOAuthState,
  type OAuthProviderConfig,
  type OAuthProviderId,
} from './oauth-providers';

export interface OAuthHttpAdapter {
  exchangeCode(params: {
    config: OAuthProviderConfig;
    code: string;
    codeVerifier: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  }>;
  fetchProfile(params: {
    config: OAuthProviderConfig;
    accessToken: string;
  }): Promise<{
    id: string;
    email: string;
    emailVerified: boolean;
    name?: string;
  }>;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_EXPIRES_IN = '1h';

export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

type RotationOutcome =
  | {
      ok: true;
      access_token: string;
      refresh_token: string;
      user_email: string;
    }
  | { ok: false; reason: 'invalid' | 'reuse' | 'expired' };

@Injectable()
export class OAuthService {
  private readonly httpAdapter: OAuthHttpAdapter;

  constructor(
    @InjectDataSource() private readonly database: DataSource,
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly vaultService: CredentialVaultService,
    @Optional() httpAdapter?: OAuthHttpAdapter,
  ) {
    this.httpAdapter = httpAdapter ?? this.createDefaultHttpAdapter();
  }

  private getStateSecret(): string {
    const secret = (
      this.configService.get<string>('OAUTH_STATE_SECRET') ||
      this.configService.get<string>('SECRET') ||
      process.env.OAUTH_STATE_SECRET ||
      process.env.SECRET ||
      ''
    ).trim();
    if (!secret) {
      throw new InternalServerErrorException(
        'OAuth state signing secret is not configured.',
      );
    }
    return secret;
  }

  private getProviderCredentials(config: OAuthProviderConfig) {
    const clientId = (
      this.configService.get<string>(config.clientIdEnv) ||
      process.env[config.clientIdEnv] ||
      ''
    ).trim();
    const clientSecret = (
      this.configService.get<string>(config.clientSecretEnv) ||
      process.env[config.clientSecretEnv] ||
      ''
    ).trim();
    const redirectUri = (
      this.configService.get<string>(config.redirectUriEnv) ||
      process.env[config.redirectUriEnv] ||
      ''
    ).trim();
    if (!clientId || !clientSecret || !redirectUri) {
      throw new InternalServerErrorException(
        `OAuth provider "${config.id}" is not configured.`,
      );
    }
    return { clientId, clientSecret, redirectUri };
  }

  private createDefaultHttpAdapter(): OAuthHttpAdapter {
    return {
      exchangeCode: async ({
        config,
        code,
        codeVerifier,
        clientId,
        clientSecret,
        redirectUri,
      }) => {
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: codeVerifier,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
        });
        const res = await fetch(config.tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: body.toString(),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          throw new UnauthorizedException(
            `OAuth token exchange failed for ${config.id}.`,
          );
        }
        return res.json();
      },
      fetchProfile: async ({ config, accessToken }) => {
        const res = await fetch(config.userInfoUrl, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          throw new UnauthorizedException(
            `Failed to fetch OAuth profile from ${config.id}.`,
          );
        }
        const data = (await res.json()) as Record<string, any>;
        let email = typeof data.email === 'string' ? data.email.trim() : '';
        let emailVerified =
          config.id === 'google'
            ? Boolean(data.email_verified)
            : config.id === 'github'
            ? false
            : Boolean(email);

        if (config.id === 'github') {
          const emailRes = await fetch('https://api.github.com/user/emails', {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(15000),
          });
          if (emailRes.ok) {
            const emails = (await emailRes.json()) as Array<{
              email: string;
              primary: boolean;
              verified: boolean;
            }>;
            const lowerPublic = email.toLowerCase();
            const picked =
              emails.find((entry) => entry.primary && entry.verified) ??
              (lowerPublic
                ? emails.find(
                    (entry) =>
                      entry.verified &&
                      entry.email.trim().toLowerCase() === lowerPublic,
                  )
                : undefined) ??
              emails.find((entry) => entry.verified);
            if (picked) {
              email = picked.email.trim();
              emailVerified = true;
            }
          }
        }

        const providerId = String(data.sub ?? data.id ?? '').trim();
        if (!providerId || !email) {
          throw new UnauthorizedException(
            `OAuth profile from ${config.id} is missing id or verified email.`,
          );
        }
        return {
          id: providerId,
          email: email.toLowerCase(),
          emailVerified,
          name: typeof data.name === 'string' ? data.name.trim() : undefined,
        };
      },
    };
  }

  startAuth(
    providerParam: string,
    options?: { userEmail?: string; scopes?: string[] },
  ): {
    provider: OAuthProviderId;
    authUrl: string;
    state: string;
    cookieMaxAgeMs: number;
  } {
    const config = resolveOAuthProvider(providerParam);
    const { clientId, redirectUri } = this.getProviderCredentials(config);
    const pkce = generatePkcePair();
    const scopes =
      options?.scopes && options.scopes.length > 0
        ? options.scopes
        : config.defaultScopes;
    const state = signOAuthState(
      {
        provider: config.id,
        nonce: randomBytes(16).toString('hex'),
        codeVerifier: pkce.codeVerifier,
        exp: Date.now() + STATE_TTL_MS,
        ...(options?.userEmail ? { userEmail: options.userEmail } : {}),
        scopes,
      },
      this.getStateSecret(),
    );

    const url = new URL(config.authUrl);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', pkce.codeChallenge);
    url.searchParams.set('code_challenge_method', pkce.method);
    if (config.extraAuthParams) {
      for (const [k, v] of Object.entries(config.extraAuthParams)) {
        url.searchParams.set(k, v);
      }
    }

    return {
      provider: config.id,
      authUrl: url.toString(),
      state,
      cookieMaxAgeMs: STATE_TTL_MS,
    };
  }

  async handleCallback(params: {
    provider: string;
    code?: string;
    state?: string;
    stateCookie?: string;
  }): Promise<{
    provider: OAuthProviderId;
    access_token: string;
    refresh_token: string;
    user: { id: string; email: string; name?: string };
  }> {
    const config = resolveOAuthProvider(params.provider);
    if (!params.code || !params.code.trim()) {
      throw new BadRequestException('Missing authorization code.');
    }
    if (!params.state || !params.stateCookie) {
      throw new BadRequestException('Missing OAuth state.');
    }
    if (!constantTimeEqualString(params.state, params.stateCookie)) {
      throw new UnauthorizedException('OAuth state cookie mismatch.');
    }
    const verifiedState = verifyOAuthState(
      params.state,
      this.getStateSecret(),
      config.id,
    );
    if (!verifiedState) {
      throw new UnauthorizedException('Invalid or expired OAuth state.');
    }

    const { clientId, clientSecret, redirectUri } =
      this.getProviderCredentials(config);

    const tokenData = await this.httpAdapter.exchangeCode({
      config,
      code: params.code.trim(),
      codeVerifier: verifiedState.codeVerifier,
      clientId,
      clientSecret,
      redirectUri,
    });
    if (!tokenData?.access_token) {
      throw new UnauthorizedException(
        `OAuth provider "${config.id}" did not return an access token.`,
      );
    }

    const profile = await this.httpAdapter.fetchProfile({
      config,
      accessToken: tokenData.access_token,
    });
    if (!profile.emailVerified) {
      throw new UnauthorizedException(
        'OAuth provider email must be verified to sign in.',
      );
    }

    const normalizedEmail = profile.email.trim().toLowerCase();
    let user = await this.usersService.findOne(normalizedEmail);
    if (!user) {
      await this.usersService.createOne({
        email: normalizedEmail,
        name: profile.name || normalizedEmail.split('@')[0],
        password: randomBytes(32).toString('hex'),
      });
      user = await this.usersService.findOne(normalizedEmail);
    }

    await this.database.query(
      `INSERT INTO oauth_accounts (user_email, provider, provider_account_id, email, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (provider, provider_account_id) DO UPDATE
         SET user_email = EXCLUDED.user_email,
             email = EXCLUDED.email,
             updated_at = now()`,
      [normalizedEmail, config.id, profile.id, normalizedEmail],
    );

    const grantedScopes = tokenData.scope
      ? tokenData.scope.split(/[,\s]+/).filter(Boolean)
      : verifiedState.scopes ?? config.defaultScopes;
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000)
      : null;

    await this.vaultService.storeCredential({
      userEmail: normalizedEmail,
      provider: config.id,
      payload: {
        access_token: tokenData.access_token,
        ...(tokenData.refresh_token
          ? { refresh_token: tokenData.refresh_token }
          : {}),
        token_type: tokenData.token_type ?? 'Bearer',
      },
      scopes: grantedScopes,
      expiresAt,
    });

    const userId = user?.id ?? normalizedEmail;
    const accessToken = this.jwtService.sign(
      { username: normalizedEmail, sub: userId },
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
    );
    const refreshToken = await this.issueRefreshToken(normalizedEmail);

    return {
      provider: config.id,
      access_token: accessToken,
      refresh_token: refreshToken.rawToken,
      user: {
        id: userId,
        email: normalizedEmail,
        ...(user?.name ? { name: user.name } : {}),
      },
    };
  }

  async issueRefreshToken(
    userEmail: string,
    familyId: string = randomUUID(),
    db: Pick<DataSource, 'query'> = this.database,
  ): Promise<{ id: string; familyId: string; rawToken: string }> {
    const id = randomUUID();
    const rawToken = `lwr_${randomBytes(32).toString('base64url')}`;
    const tokenHash = hashRefreshToken(rawToken);
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);

    await db.query(
      `INSERT INTO refresh_tokens (id, family_id, user_email, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, familyId, userEmail.trim().toLowerCase(), tokenHash, expiresAt],
    );
    return { id, familyId, rawToken };
  }

  async rotateRefreshToken(rawToken: string | undefined): Promise<{
    access_token: string;
    refresh_token: string;
    user_email: string;
  }> {
    if (!rawToken || !rawToken.trim()) {
      throw new UnauthorizedException('Refresh token is required.');
    }
    const tokenHash = hashRefreshToken(rawToken.trim());

    // Return failure outcomes instead of throwing inside the transaction so
    // TypeORM commits revocation updates on reuse detection and expiry.
    const outcome = await this.database.transaction<RotationOutcome>(
      async (manager) => {
        const [existing] = await manager.query<
          Array<{
            id: string;
            family_id: string;
            user_email: string;
            expires_at: Date | string;
            revoked_at: Date | string | null;
            replaced_by_id: string | null;
          }>
        >(
          `SELECT id, family_id, user_email, expires_at, revoked_at, replaced_by_id
           FROM refresh_tokens
           WHERE token_hash = $1
           FOR UPDATE`,
          [tokenHash],
        );

        if (!existing) {
          return { ok: false, reason: 'invalid' };
        }

        // Reuse detection: presenting a revoked or already-rotated token revokes the entire family.
        if (existing.revoked_at || existing.replaced_by_id) {
          await manager.query(
            `UPDATE refresh_tokens
             SET revoked_at = COALESCE(revoked_at, now())
             WHERE family_id = $1`,
            [existing.family_id],
          );
          return { ok: false, reason: 'reuse' };
        }

        if (new Date(existing.expires_at).getTime() <= Date.now()) {
          await manager.query(
            `UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1`,
            [existing.id],
          );
          return { ok: false, reason: 'expired' };
        }

        const next = await this.issueRefreshToken(
          existing.user_email,
          existing.family_id,
          manager,
        );
        await manager.query(
          `UPDATE refresh_tokens
           SET revoked_at = now(), replaced_by_id = $2
           WHERE id = $1`,
          [existing.id, next.id],
        );

        const user = await this.usersService.findOne(existing.user_email);
        const accessToken = this.jwtService.sign(
          {
            username: existing.user_email,
            sub: user?.id ?? existing.user_email,
          },
          { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
        );

        return {
          ok: true,
          access_token: accessToken,
          refresh_token: next.rawToken,
          user_email: existing.user_email,
        };
      },
    );

    if (outcome.ok === false) {
      if (outcome.reason === 'reuse') {
        throw new UnauthorizedException(
          'Refresh token reuse detected. Session family revoked.',
        );
      }
      if (outcome.reason === 'expired') {
        throw new UnauthorizedException('Refresh token expired.');
      }
      throw new UnauthorizedException('Invalid refresh token.');
    }

    return {
      access_token: outcome.access_token,
      refresh_token: outcome.refresh_token,
      user_email: outcome.user_email,
    };
  }

  async revokeRefreshToken(
    rawToken: string | undefined,
  ): Promise<{ ok: true }> {
    if (!rawToken || !rawToken.trim()) {
      return { ok: true };
    }
    const tokenHash = hashRefreshToken(rawToken.trim());
    const [existing] = await this.database.query<Array<{ family_id: string }>>(
      `SELECT family_id FROM refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    if (existing) {
      await this.database.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = $1`,
        [existing.family_id],
      );
    }
    return { ok: true };
  }
}
