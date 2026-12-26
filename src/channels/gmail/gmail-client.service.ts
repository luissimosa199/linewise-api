import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MailboxApiError,
  MailboxReauthRequiredError,
  type MailboxHistoryResult,
  type MailboxLabel,
  type MailboxListResult,
  type MailboxMessage,
  type MailboxProfile,
  type MailboxProvider,
  type MailboxTokenSet,
} from './mailbox-provider.interface';

export const GMAIL_READONLY_SCOPE =
  'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_MODIFY_SCOPE =
  'https://www.googleapis.com/auth/gmail.modify';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const REQUEST_TIMEOUT_MS = 20_000;

export function decodeBase64Url(data: string): Buffer {
  return Buffer.from(data.trim(), 'base64url');
}

export function sortMailboxLabels(labels: MailboxLabel[]): MailboxLabel[] {
  return [...labels].sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'user' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

@Injectable()
export class GmailClientService implements MailboxProvider {
  readonly providerId = 'gmail' as const;

  constructor(private readonly configService: ConfigService) {}

  getAuthBaseUrl(): string {
    return GOOGLE_AUTH_URL;
  }

  getOAuthConfig(): {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  } {
    const clientId = (
      this.configService.get<string>('GOOGLE_OAUTH_CLIENT_ID') ||
      process.env.GOOGLE_OAUTH_CLIENT_ID ||
      ''
    ).trim();
    const clientSecret = (
      this.configService.get<string>('GOOGLE_OAUTH_CLIENT_SECRET') ||
      process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
      ''
    ).trim();
    const redirectUri = (
      this.configService.get<string>('GOOGLE_GMAIL_REDIRECT_URI') ||
      process.env.GOOGLE_GMAIL_REDIRECT_URI ||
      ''
    ).trim();
    if (!clientId || !clientSecret || !redirectUri) {
      throw new InternalServerErrorException(
        'Gmail OAuth credentials are not configured.',
      );
    }
    return { clientId, clientSecret, redirectUri };
  }

  async exchangeAuthCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<MailboxTokenSet> {
    const { clientId, clientSecret } = this.getOAuthConfig();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      code_verifier: params.codeVerifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: params.redirectUri,
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !payload.access_token) {
      const errCode = typeof payload.error === 'string' ? payload.error : '';
      if (errCode === 'invalid_grant') {
        throw new MailboxReauthRequiredError(
          'Google authorization code was rejected or expired.',
        );
      }
      throw new MailboxApiError(
        `Google token exchange failed (${res.status}).`,
        res.status,
      );
    }
    return {
      access_token: String(payload.access_token),
      ...(payload.refresh_token
        ? { refresh_token: String(payload.refresh_token) }
        : {}),
      ...(payload.expires_in !== undefined
        ? { expires_in: Number(payload.expires_in) }
        : {}),
      ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
      ...(typeof payload.token_type === 'string'
        ? { token_type: payload.token_type }
        : {}),
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<MailboxTokenSet> {
    const { clientId, clientSecret } = this.getOAuthConfig();
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !payload.access_token) {
      const errCode = typeof payload.error === 'string' ? payload.error : '';
      if (errCode === 'invalid_grant' || res.status === 401) {
        throw new MailboxReauthRequiredError(
          'Google access was revoked or expired. Reconnect Gmail to resume syncing.',
        );
      }
      throw new MailboxApiError(
        `Failed to refresh Google OAuth token (${res.status}).`,
        res.status,
      );
    }
    return {
      access_token: String(payload.access_token),
      ...(payload.refresh_token
        ? { refresh_token: String(payload.refresh_token) }
        : {}),
      ...(payload.expires_in !== undefined
        ? { expires_in: Number(payload.expires_in) }
        : {}),
      ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
      ...(typeof payload.token_type === 'string'
        ? { token_type: payload.token_type }
        : {}),
    };
  }

  async revokeToken(token: string): Promise<void> {
    const body = new URLSearchParams({ token });
    await fetch(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  private async requestJson<T>(
    accessToken: string,
    path: string,
    init?: RequestInit,
  ): Promise<T> {
    const res = await fetch(`${GMAIL_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401) {
      throw new MailboxReauthRequiredError(
        'Gmail API rejected the access token.',
      );
    }
    if (!res.ok) {
      throw new MailboxApiError(
        `Gmail API request failed (${res.status}).`,
        res.status,
      );
    }
    return (await res.json()) as T;
  }

  async getProfile(accessToken: string): Promise<MailboxProfile> {
    const data = await this.requestJson<{
      emailAddress?: string;
      historyId?: string | number;
    }>(accessToken, '/profile');
    const emailAddress = (data.emailAddress ?? '').trim().toLowerCase();
    if (!emailAddress) {
      throw new MailboxApiError('Gmail profile did not include an email.', 502);
    }
    return {
      emailAddress,
      historyId:
        data.historyId !== undefined && data.historyId !== null
          ? String(data.historyId)
          : null,
    };
  }

  async listLabels(accessToken: string): Promise<MailboxLabel[]> {
    const data = await this.requestJson<{
      labels?: Array<{ id?: string; name?: string; type?: string }>;
    }>(accessToken, '/labels');
    const labels: MailboxLabel[] = (data.labels ?? [])
      .filter((entry): entry is { id: string; name: string; type?: string } =>
        Boolean(entry?.id && entry?.name),
      )
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        type: entry.type === 'user' ? 'user' : 'system',
      }));
    return sortMailboxLabels(labels);
  }

  async listMessagesByLabel(params: {
    accessToken: string;
    labelId: string;
    query?: string;
    maxResults: number;
  }): Promise<MailboxListResult> {
    const qs = new URLSearchParams();
    qs.append('labelIds', params.labelId);
    qs.set('maxResults', String(Math.min(100, Math.max(1, params.maxResults))));
    if (params.query) {
      qs.set('q', params.query);
    }
    const data = await this.requestJson<{
      messages?: Array<{ id?: string }>;
      nextPageToken?: string;
    }>(params.accessToken, `/messages?${qs.toString()}`);
    return {
      messageIds: (data.messages ?? [])
        .map((m) => m?.id)
        .filter((id): id is string => Boolean(id)),
      nextPageToken: data.nextPageToken ?? null,
    };
  }

  async listHistory(params: {
    accessToken: string;
    startHistoryId: string;
    labelId: string;
    maxResults: number;
  }): Promise<MailboxHistoryResult> {
    const qs = new URLSearchParams();
    qs.set('startHistoryId', params.startHistoryId);
    qs.set('labelId', params.labelId);
    qs.append('historyTypes', 'messageAdded');
    qs.append('historyTypes', 'labelAdded');
    qs.set('maxResults', String(Math.min(100, Math.max(1, params.maxResults))));

    try {
      const data = await this.requestJson<{
        history?: Array<{
          messagesAdded?: Array<{ message?: { id?: string } }>;
          labelsAdded?: Array<{
            message?: { id?: string };
            labelIds?: string[];
          }>;
        }>;
        historyId?: string | number;
      }>(params.accessToken, `/history?${qs.toString()}`);

      const ids = new Set<string>();
      for (const entry of data.history ?? []) {
        for (const added of entry.messagesAdded ?? []) {
          if (added?.message?.id) ids.add(added.message.id);
        }
        for (const labeled of entry.labelsAdded ?? []) {
          if (
            labeled?.message?.id &&
            (!labeled.labelIds || labeled.labelIds.includes(params.labelId))
          ) {
            ids.add(labeled.message.id);
          }
        }
      }
      return {
        messageIds: Array.from(ids),
        historyId:
          data.historyId !== undefined && data.historyId !== null
            ? String(data.historyId)
            : params.startHistoryId,
        historyExpired: false,
      };
    } catch (err) {
      if (err instanceof MailboxApiError && err.statusCode === 404) {
        return { messageIds: [], historyId: null, historyExpired: true };
      }
      throw err;
    }
  }

  async getMessage(params: {
    accessToken: string;
    messageId: string;
  }): Promise<MailboxMessage> {
    const data = await this.requestJson<{
      id: string;
      threadId?: string;
      internalDate?: string;
      labelIds?: string[];
      payload?: MailboxMessage['payload'];
    }>(
      params.accessToken,
      `/messages/${encodeURIComponent(params.messageId)}?format=full`,
    );
    return {
      id: data.id,
      threadId: data.threadId ?? null,
      internalDate: data.internalDate ?? null,
      labelIds: Array.isArray(data.labelIds) ? data.labelIds : [],
      payload: data.payload,
    };
  }

  async getAttachment(params: {
    accessToken: string;
    messageId: string;
    attachmentId: string;
  }): Promise<Buffer> {
    const data = await this.requestJson<{ data?: string }>(
      params.accessToken,
      `/messages/${encodeURIComponent(
        params.messageId,
      )}/attachments/${encodeURIComponent(params.attachmentId)}`,
    );
    if (!data.data) {
      throw new MailboxApiError('Gmail attachment response was empty.', 502);
    }
    return decodeBase64Url(data.data);
  }

  async modifyMessageLabels(params: {
    accessToken: string;
    messageId: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }): Promise<void> {
    await this.requestJson(
      params.accessToken,
      `/messages/${encodeURIComponent(params.messageId)}/modify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(params.addLabelIds?.length
            ? { addLabelIds: params.addLabelIds }
            : {}),
          ...(params.removeLabelIds?.length
            ? { removeLabelIds: params.removeLabelIds }
            : {}),
        }),
      },
    );
  }
}
