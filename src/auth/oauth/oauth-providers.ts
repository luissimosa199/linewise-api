import { BadRequestException } from '@nestjs/common';
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export type OAuthProviderId = 'google' | 'meta' | 'github';

export interface OAuthProviderConfig {
  id: OAuthProviderId;
  authUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  redirectUriEnv: string;
  defaultScopes: string[];
  extraAuthParams?: Record<string, string>;
}

export const OAUTH_PROVIDERS: Record<OAuthProviderId, OAuthProviderConfig> = {
  google: {
    id: 'google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    clientIdEnv: 'GOOGLE_OAUTH_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_OAUTH_CLIENT_SECRET',
    redirectUriEnv: 'GOOGLE_OAUTH_REDIRECT_URI',
    defaultScopes: [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/drive.file',
    ],
    extraAuthParams: {
      access_type: 'offline',
      prompt: 'consent',
    },
  },
  meta: {
    id: 'meta',
    authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    userInfoUrl: 'https://graph.facebook.com/v21.0/me?fields=id,name,email',
    clientIdEnv: 'META_OAUTH_CLIENT_ID',
    clientSecretEnv: 'META_OAUTH_CLIENT_SECRET',
    redirectUriEnv: 'META_OAUTH_REDIRECT_URI',
    defaultScopes: ['email', 'public_profile'],
  },
  github: {
    id: 'github',
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userInfoUrl: 'https://api.github.com/user',
    clientIdEnv: 'GITHUB_OAUTH_CLIENT_ID',
    clientSecretEnv: 'GITHUB_OAUTH_CLIENT_SECRET',
    redirectUriEnv: 'GITHUB_OAUTH_REDIRECT_URI',
    defaultScopes: ['read:user', 'user:email'],
  },
};

export function resolveOAuthProvider(provider: string): OAuthProviderConfig {
  const normalized = (provider ?? '').trim().toLowerCase() as OAuthProviderId;
  const config = OAUTH_PROVIDERS[normalized];
  if (!config) {
    throw new BadRequestException(`Unsupported OAuth provider "${provider}".`);
  }
  return config;
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  method: 'S256';
} {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return { codeVerifier, codeChallenge, method: 'S256' };
}

export interface SignedOAuthStatePayload {
  provider: OAuthProviderId;
  nonce: string;
  codeVerifier: string;
  exp: number;
  userEmail?: string;
  scopes?: string[];
}

export function signOAuthState(
  payload: SignedOAuthStatePayload,
  secret: string,
): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = createHmac('sha256', secret).update(body, 'utf8').digest();
  return `${body}.${sig.toString('base64url')}`;
}

export function verifyOAuthState(
  token: string | undefined,
  secret: string,
  expectedProvider: OAuthProviderId,
  nowMs = Date.now(),
): SignedOAuthStatePayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sigEncoded] = parts;
  if (!body || !sigEncoded) return null;

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigEncoded, 'base64url');
  } catch {
    return null;
  }
  const expectedSig = createHmac('sha256', secret)
    .update(body, 'utf8')
    .digest();
  if (
    actualSig.length !== expectedSig.length ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return null;
  }

  let payload: SignedOAuthStatePayload;
  try {
    payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as SignedOAuthStatePayload;
  } catch {
    return null;
  }

  if (
    !payload ||
    payload.provider !== expectedProvider ||
    typeof payload.nonce !== 'string' ||
    !payload.nonce ||
    typeof payload.codeVerifier !== 'string' ||
    !payload.codeVerifier ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowMs
  ) {
    return null;
  }

  return payload;
}

export function constantTimeEqualString(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
