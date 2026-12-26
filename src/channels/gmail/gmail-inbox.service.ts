import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import {
  constantTimeEqualString,
  generatePkcePair,
  signOAuthState,
  verifyOAuthState,
} from '../../auth/oauth/oauth-providers';
import {
  deterministicUuid,
  extractEmailAddress,
} from '../email/inbound-email.service';
import { ReceiptUploadsService } from '../../receipt-uploads/receipt-uploads.service';
import { CredentialVaultService } from '../../vault/credential-vault.service';
import {
  GMAIL_MODIFY_SCOPE,
  GMAIL_READONLY_SCOPE,
  decodeBase64Url,
} from './gmail-client.service';
import {
  MailboxReauthRequiredError,
  type MailboxLabel,
  type MailboxMessage,
  type MailboxMessagePart,
  type MailboxPostAction,
  type MailboxProvider,
  type MailboxSyncLogStatus,
} from './mailbox-provider.interface';

export const MAILBOX_PROVIDER = Symbol('MAILBOX_PROVIDER');

export interface GmailConnectionRow {
  id: string;
  user_email: string;
  provider: string;
  mailbox_email: string;
  watch_label_id: string | null;
  watch_label_name: string | null;
  post_action: MailboxPostAction;
  processed_label_id: string | null;
  processed_label_name: string | null;
  is_active: boolean;
  sync_cursor: string | null;
  last_synced_at: Date | string | null;
  last_error: string | null;
  status: 'connected' | 'needs_reauth' | 'error' | 'disconnected';
  created_at: Date | string;
  updated_at: Date | string;
}

export interface GmailConfigResponse {
  connected: boolean;
  status: 'connected' | 'needs_reauth' | 'error' | 'disconnected';
  mailbox_email: string | null;
  watch_label_id: string | null;
  watch_label_name: string | null;
  post_action: MailboxPostAction;
  processed_label_id: string | null;
  processed_label_name: string | null;
  is_active: boolean;
  has_modify_scope: boolean;
  last_synced_at: string | null;
  last_error: string | null;
}

export interface UpdateGmailConfigInput {
  watch_label_id?: string | null;
  watch_label_name?: string | null;
  post_action?: MailboxPostAction;
  processed_label_id?: string | null;
  processed_label_name?: string | null;
  is_active?: boolean;
}

export interface GmailSyncLogRecord {
  id: string;
  provider_message_id: string;
  thread_id: string | null;
  from_address: string;
  subject: string | null;
  received_at: string | null;
  status: MailboxSyncLogStatus;
  attachment_count: number;
  receipt_upload_ids: string[];
  error_message: string | null;
  synced_at: string;
}

export interface GmailSyncSummary {
  fetched: number;
  queued: number;
  skipped: number;
  no_attachments: number;
  failed: number;
}

export interface ExtractedAttachmentPart {
  partKey: string;
  filename: string;
  mimeType: string;
  attachmentId?: string;
  inlineData?: string;
  size?: number;
}

interface StoredGmailTokens {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MANUAL_SYNC_COOLDOWN_MS = 30 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const MAX_MESSAGES_PER_SYNC = 25;
const MAX_ATTACHMENTS_PER_EMAIL = 10;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const INITIAL_SYNC_QUERY = 'newer_than:30d';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const VALID_POST_ACTIONS = new Set<MailboxPostAction>([
  'keep',
  'add_processed_label',
  'remove_watch_label',
]);
const SUPPORTED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

function normalizeUserEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function extractHeaderValue(
  part: MailboxMessagePart | undefined,
  headerName: string,
): string {
  const target = headerName.toLowerCase();
  const headers = part?.headers ?? [];
  for (const h of headers) {
    if (h?.name?.toLowerCase() === target && typeof h.value === 'string') {
      return h.value;
    }
  }
  return '';
}

function resolveSupportedMime(part: MailboxMessagePart): string | null {
  const ct = (part.mimeType ?? '').split(';')[0].trim().toLowerCase();
  const filename = (part.filename ?? '').trim().toLowerCase();
  if (SUPPORTED_IMAGE_TYPES.has(ct))
    return ct === 'image/jpg' ? 'image/jpeg' : ct;
  if (ct === 'application/pdf') return 'application/pdf';
  if (ct === 'application/octet-stream' || !ct) {
    if (/\.jpe?g$/.test(filename)) return 'image/jpeg';
    if (/\.png$/.test(filename)) return 'image/png';
    if (/\.webp$/.test(filename)) return 'image/webp';
    if (/\.pdf$/.test(filename)) return 'application/pdf';
  }
  return null;
}

export function collectSupportedAttachments(
  payload: MailboxMessagePart | undefined,
): ExtractedAttachmentPart[] {
  const results: ExtractedAttachmentPart[] = [];
  if (!payload) return results;

  const visit = (part: MailboxMessagePart, path: string) => {
    if (results.length >= MAX_ATTACHMENTS_PER_EMAIL) return;

    const resolvedMime = resolveSupportedMime(part);
    const hasBinary = Boolean(part.body?.attachmentId || part.body?.data);
    if (resolvedMime && hasBinary) {
      results.push({
        partKey: part.partId || path,
        filename: (part.filename ?? `attachment-${path}`).trim(),
        mimeType: resolvedMime,
        ...(part.body?.attachmentId
          ? { attachmentId: part.body.attachmentId }
          : {}),
        ...(part.body?.data ? { inlineData: part.body.data } : {}),
        ...(typeof part.body?.size === 'number'
          ? { size: part.body.size }
          : {}),
      });
    }

    if (Array.isArray(part.parts)) {
      part.parts.forEach((child, index) => {
        visit(child, `${path}.${index}`);
      });
    }
  };

  visit(payload, '0');
  return results;
}

function hasGmailModifyScope(scopes: string[]): boolean {
  return scopes.some(
    (s) => s === GMAIL_MODIFY_SCOPE || s === 'https://mail.google.com/',
  );
}

function sanitizeErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message
      .replace(/ya29\.[A-Za-z0-9._-]+/g, '[redacted]')
      .replace(/1\/\/[A-Za-z0-9._-]+/g, '[redacted]')
      .slice(0, 500);
  }
  return fallback;
}

function parseReceivedAt(message: MailboxMessage): Date | null {
  if (message.internalDate && /^\d+$/.test(message.internalDate)) {
    const ms = Number(message.internalDate);
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms);
    }
  }
  const dateHeader = extractHeaderValue(message.payload, 'Date');
  if (dateHeader) {
    const parsed = new Date(dateHeader);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

@Injectable()
export class GmailInboxService {
  private readonly logger = new Logger(GmailInboxService.name);
  private readonly lastManualSyncAt = new Map<string, number>();

  constructor(
    @InjectDataSource() private readonly database: DataSource,
    private readonly configService: ConfigService,
    private readonly vaultService: CredentialVaultService,
    private readonly receiptUploads: ReceiptUploadsService,
    @Inject(MAILBOX_PROVIDER) private readonly mailbox: MailboxProvider,
  ) {}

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

  private getGmailOAuthSettings() {
    const clientId = (
      this.configService.get<string>('GOOGLE_OAUTH_CLIENT_ID') ||
      process.env.GOOGLE_OAUTH_CLIENT_ID ||
      ''
    ).trim();
    const redirectUri = (
      this.configService.get<string>('GOOGLE_GMAIL_REDIRECT_URI') ||
      process.env.GOOGLE_GMAIL_REDIRECT_URI ||
      ''
    ).trim();
    if (!clientId || !redirectUri) {
      throw new InternalServerErrorException(
        'Gmail OAuth credentials are not configured.',
      );
    }
    return { clientId, redirectUri };
  }

  getFrontendChannelsUrl(query: Record<string, string>): string {
    const base = (
      this.configService.get<string>('FRONTEND_URL') ||
      process.env.FRONTEND_URL ||
      'http://localhost:3000'
    )
      .trim()
      .replace(/\/+$/, '');
    const qs = new URLSearchParams(query);
    return `${base}/channels?${qs.toString()}`;
  }

  startOAuth(
    userEmail: string,
    options?: { upgradeModify?: boolean },
  ): {
    authUrl: string;
    state: string;
    cookieMaxAgeMs: number;
  } {
    const { clientId, redirectUri } = this.getGmailOAuthSettings();
    const pkce = generatePkcePair();
    const gmailScope = options?.upgradeModify
      ? GMAIL_MODIFY_SCOPE
      : GMAIL_READONLY_SCOPE;
    const scopes = ['openid', 'email', gmailScope];
    const state = signOAuthState(
      {
        provider: 'google',
        nonce: randomBytes(16).toString('hex'),
        codeVerifier: pkce.codeVerifier,
        exp: Date.now() + OAUTH_STATE_TTL_MS,
        userEmail: normalizeUserEmail(userEmail),
        scopes,
      },
      this.getStateSecret(),
    );

    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'false');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', pkce.codeChallenge);
    url.searchParams.set('code_challenge_method', pkce.method);

    return {
      authUrl: url.toString(),
      state,
      cookieMaxAgeMs: OAUTH_STATE_TTL_MS,
    };
  }

  async handleOAuthCallback(params: {
    code?: string;
    state?: string;
    stateCookie?: string;
    error?: string;
  }): Promise<{ redirectUrl: string; mailboxEmail?: string }> {
    if (!params.state || !params.state.trim()) {
      throw new BadRequestException('Missing OAuth state.');
    }
    if (
      params.stateCookie &&
      !constantTimeEqualString(params.state, params.stateCookie)
    ) {
      throw new UnauthorizedException('OAuth state cookie mismatch.');
    }
    const verified = verifyOAuthState(
      params.state,
      this.getStateSecret(),
      'google',
    );
    const hasGmailScope = Boolean(
      verified?.scopes?.some(
        (s) => s === GMAIL_READONLY_SCOPE || s === GMAIL_MODIFY_SCOPE,
      ),
    );
    if (!verified || !verified.userEmail || !hasGmailScope) {
      throw new UnauthorizedException('Invalid or expired OAuth state.');
    }

    if (params.error) {
      return {
        redirectUrl: this.getFrontendChannelsUrl({
          gmail: 'error',
          reason: params.error.slice(0, 64),
        }),
      };
    }

    if (!params.code || !params.code.trim()) {
      throw new BadRequestException('Missing authorization code.');
    }

    const userEmail = normalizeUserEmail(verified.userEmail);
    const { redirectUri } = this.getGmailOAuthSettings();

    try {
      const tokenSet = await this.mailbox.exchangeAuthCode({
        code: params.code.trim(),
        codeVerifier: verified.codeVerifier,
        redirectUri,
      });
      const profile = await this.mailbox.getProfile(tokenSet.access_token);

      const existingCred = await this.vaultService
        .getCredential<StoredGmailTokens>(userEmail, 'gmail')
        .catch(() => null);
      const refreshToken =
        tokenSet.refresh_token ?? existingCred?.payload?.refresh_token;
      const grantedScopes = tokenSet.scope
        ? tokenSet.scope.split(/[,\s]+/).filter(Boolean)
        : verified.scopes ?? [GMAIL_READONLY_SCOPE];
      const expiresAt = tokenSet.expires_in
        ? new Date(Date.now() + Number(tokenSet.expires_in) * 1000)
        : null;

      await this.vaultService.storeCredential({
        userEmail,
        provider: 'gmail',
        payload: {
          access_token: tokenSet.access_token,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          token_type: tokenSet.token_type ?? 'Bearer',
        },
        scopes: grantedScopes,
        expiresAt,
      });

      await this.database.query(
        `INSERT INTO inbox_email_connections
          (user_email, provider, mailbox_email, status, last_error, sync_cursor, updated_at)
         VALUES ($1, 'gmail', $2, 'connected', NULL, $3, now())
         ON CONFLICT (user_email, provider) DO UPDATE
           SET mailbox_email = EXCLUDED.mailbox_email,
               status = 'connected',
               last_error = NULL,
               sync_cursor = CASE
                 WHEN inbox_email_connections.mailbox_email <> EXCLUDED.mailbox_email THEN NULL
                 ELSE inbox_email_connections.sync_cursor
               END,
               watch_label_id = CASE
                 WHEN inbox_email_connections.mailbox_email <> EXCLUDED.mailbox_email THEN NULL
                 ELSE inbox_email_connections.watch_label_id
               END,
               watch_label_name = CASE
                 WHEN inbox_email_connections.mailbox_email <> EXCLUDED.mailbox_email THEN NULL
                 ELSE inbox_email_connections.watch_label_name
               END,
               is_active = CASE
                 WHEN inbox_email_connections.mailbox_email <> EXCLUDED.mailbox_email THEN false
                 ELSE inbox_email_connections.is_active
               END,
               updated_at = now()`,
        [userEmail, profile.emailAddress, profile.historyId],
      );

      return {
        mailboxEmail: profile.emailAddress,
        redirectUrl: this.getFrontendChannelsUrl({ gmail: 'connected' }),
      };
    } catch (err) {
      const reason =
        err instanceof MailboxReauthRequiredError
          ? 'invalid_grant'
          : 'exchange_failed';
      this.logger.warn(
        `Gmail OAuth callback failed for ${userEmail}: ${sanitizeErrorMessage(
          err,
          reason,
        )}`,
      );
      return {
        redirectUrl: this.getFrontendChannelsUrl({ gmail: 'error', reason }),
      };
    }
  }

  private async getConnectionRow(
    userEmail: string,
  ): Promise<GmailConnectionRow | null> {
    const [row] = await this.database.query<GmailConnectionRow[]>(
      `SELECT id, user_email, provider, mailbox_email, watch_label_id, watch_label_name,
              post_action, processed_label_id, processed_label_name, is_active, sync_cursor,
              last_synced_at, last_error, status, created_at, updated_at
       FROM inbox_email_connections
       WHERE user_email = $1 AND provider = 'gmail'`,
      [normalizeUserEmail(userEmail)],
    );
    return row ?? null;
  }

  private async markNeedsReauth(
    connectionId: string,
    message = 'Google access expired or was revoked. Reconnect Gmail to resume syncing.',
  ): Promise<void> {
    await this.database.query(
      `UPDATE inbox_email_connections
       SET status = 'needs_reauth',
           is_active = false,
           last_error = $2,
           updated_at = now()
       WHERE id = $1`,
      [connectionId, message.slice(0, 500)],
    );
  }

  private async withValidAccessToken<T>(
    connection: GmailConnectionRow,
    operation: (accessToken: string, scopes: string[]) => Promise<T>,
  ): Promise<T> {
    const cred = await this.vaultService.getCredential<StoredGmailTokens>(
      connection.user_email,
      'gmail',
    );
    if (!cred?.payload?.access_token) {
      await this.markNeedsReauth(
        connection.id,
        'Stored Gmail credentials are missing. Reconnect Gmail to continue.',
      );
      throw new MailboxReauthRequiredError('Stored Gmail credentials missing.');
    }

    let currentAccessToken = cred.payload.access_token;
    let currentScopes = cred.scopes;
    const refreshToken = cred.payload.refresh_token;

    const refreshAndPersist = async (): Promise<string> => {
      if (!refreshToken) {
        throw new MailboxReauthRequiredError(
          'Google refresh token is missing. Reconnect Gmail to continue.',
        );
      }
      const refreshed = await this.mailbox.refreshAccessToken(refreshToken);
      const nextScopes = refreshed.scope
        ? refreshed.scope.split(/[,\s]+/).filter(Boolean)
        : currentScopes;
      const nextExpiresAt = refreshed.expires_in
        ? new Date(Date.now() + Number(refreshed.expires_in) * 1000)
        : null;
      await this.vaultService.storeCredential({
        userEmail: connection.user_email,
        provider: 'gmail',
        payload: {
          access_token: refreshed.access_token,
          refresh_token: refreshed.refresh_token ?? refreshToken,
          token_type: refreshed.token_type ?? 'Bearer',
        },
        scopes: nextScopes,
        expiresAt: nextExpiresAt,
      });
      currentAccessToken = refreshed.access_token;
      currentScopes = nextScopes;
      return currentAccessToken;
    };

    const isExpiring =
      cred.expires_at !== null &&
      new Date(cred.expires_at).getTime() <= Date.now() + TOKEN_REFRESH_SKEW_MS;

    try {
      if (isExpiring && refreshToken) {
        await refreshAndPersist();
      }
      try {
        return await operation(currentAccessToken, currentScopes);
      } catch (err) {
        if (err instanceof MailboxReauthRequiredError && refreshToken) {
          await refreshAndPersist();
          return await operation(currentAccessToken, currentScopes);
        }
        throw err;
      }
    } catch (err) {
      if (err instanceof MailboxReauthRequiredError) {
        await this.markNeedsReauth(connection.id, err.message);
      }
      throw err;
    }
  }

  async getConfig(userEmail: string): Promise<GmailConfigResponse> {
    const normEmail = normalizeUserEmail(userEmail);
    const row = await this.getConnectionRow(normEmail);
    if (!row) {
      return {
        connected: false,
        status: 'disconnected',
        mailbox_email: null,
        watch_label_id: null,
        watch_label_name: null,
        post_action: 'keep',
        processed_label_id: null,
        processed_label_name: null,
        is_active: false,
        has_modify_scope: false,
        last_synced_at: null,
        last_error: null,
      };
    }

    const cred = await this.vaultService
      .getCredential<StoredGmailTokens>(normEmail, 'gmail')
      .catch(() => null);
    return {
      connected: row.status !== 'disconnected',
      status: row.status,
      mailbox_email: row.mailbox_email,
      watch_label_id: row.watch_label_id ?? null,
      watch_label_name: row.watch_label_name ?? null,
      post_action: row.post_action ?? 'keep',
      processed_label_id: row.processed_label_id ?? null,
      processed_label_name: row.processed_label_name ?? null,
      is_active: Boolean(row.is_active),
      has_modify_scope: hasGmailModifyScope(cred?.scopes ?? []),
      last_synced_at: row.last_synced_at
        ? new Date(row.last_synced_at).toISOString()
        : null,
      last_error: row.last_error ?? null,
    };
  }

  async listLabels(userEmail: string): Promise<MailboxLabel[]> {
    const row = await this.getConnectionRow(userEmail);
    if (!row) {
      throw new BadRequestException('Gmail account is not connected.');
    }
    try {
      return await this.withValidAccessToken(row, (accessToken) =>
        this.mailbox.listLabels(accessToken),
      );
    } catch (err) {
      if (err instanceof MailboxReauthRequiredError) {
        throw new UnauthorizedException(err.message);
      }
      throw err;
    }
  }

  async updateConfig(
    userEmail: string,
    input: UpdateGmailConfigInput,
  ): Promise<GmailConfigResponse> {
    const normEmail = normalizeUserEmail(userEmail);
    const existing = await this.getConnectionRow(normEmail);
    if (!existing) {
      throw new BadRequestException('Gmail account is not connected.');
    }

    const watchLabelId =
      input.watch_label_id !== undefined
        ? input.watch_label_id?.trim() || null
        : existing.watch_label_id;
    const watchLabelName =
      input.watch_label_name !== undefined
        ? input.watch_label_name?.trim().slice(0, 200) || null
        : input.watch_label_id !== undefined && !watchLabelId
        ? null
        : existing.watch_label_name;

    const postAction: MailboxPostAction =
      input.post_action !== undefined
        ? input.post_action
        : existing.post_action;
    if (!VALID_POST_ACTIONS.has(postAction)) {
      throw new BadRequestException(
        'post_action must be keep, add_processed_label, or remove_watch_label.',
      );
    }

    const processedLabelId =
      input.processed_label_id !== undefined
        ? input.processed_label_id?.trim() || null
        : existing.processed_label_id;
    const processedLabelName =
      input.processed_label_name !== undefined
        ? input.processed_label_name?.trim().slice(0, 200) || null
        : input.processed_label_id !== undefined && !processedLabelId
        ? null
        : existing.processed_label_name;

    if (postAction !== 'keep') {
      const cred = await this.vaultService
        .getCredential<StoredGmailTokens>(normEmail, 'gmail')
        .catch(() => null);
      if (!hasGmailModifyScope(cred?.scopes ?? [])) {
        throw new BadRequestException(
          'Label modification requires reconnecting Gmail with modify permission.',
        );
      }
      if (postAction === 'add_processed_label' && !processedLabelId) {
        throw new BadRequestException(
          'processed_label_id is required when post_action is add_processed_label.',
        );
      }
    }

    const isActive =
      typeof input.is_active === 'boolean'
        ? input.is_active
        : existing.is_active;
    if (isActive && !watchLabelId) {
      throw new BadRequestException(
        'Select a Gmail label before enabling active syncing.',
      );
    }

    const labelChanged = watchLabelId !== existing.watch_label_id;
    const nextCursor = labelChanged ? null : existing.sync_cursor;

    await this.database.query(
      `UPDATE inbox_email_connections
       SET watch_label_id = $2,
           watch_label_name = $3,
           post_action = $4,
           processed_label_id = $5,
           processed_label_name = $6,
           is_active = $7,
           sync_cursor = $8,
           updated_at = now()
       WHERE user_email = $1 AND provider = 'gmail'`,
      [
        normEmail,
        watchLabelId,
        watchLabelName,
        postAction,
        processedLabelId,
        processedLabelName,
        isActive,
        nextCursor,
      ],
    );

    return this.getConfig(normEmail);
  }

  async syncForUser(
    userEmail: string,
    options?: { manual?: boolean },
  ): Promise<GmailSyncSummary> {
    const normEmail = normalizeUserEmail(userEmail);
    const row = await this.getConnectionRow(normEmail);
    if (!row) {
      throw new BadRequestException('Gmail account is not connected.');
    }
    if (!row.watch_label_id) {
      throw new BadRequestException(
        'Select a Gmail label to watch before syncing.',
      );
    }
    if (row.status === 'needs_reauth') {
      throw new UnauthorizedException(
        row.last_error ||
          'Google access expired or was revoked. Reconnect Gmail to resume syncing.',
      );
    }

    if (options?.manual) {
      const now = Date.now();
      const prev = this.lastManualSyncAt.get(normEmail) ?? 0;
      if (now - prev < MANUAL_SYNC_COOLDOWN_MS) {
        throw new HttpException(
          'Please wait 30 seconds between manual Gmail syncs.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      this.lastManualSyncAt.set(normEmail, now);
    }

    try {
      return await this.syncConnectionRow(row);
    } catch (err) {
      if (err instanceof MailboxReauthRequiredError) {
        throw new UnauthorizedException(err.message);
      }
      throw err;
    }
  }

  async syncConnection(connectionId: string): Promise<GmailSyncSummary> {
    const [row] = await this.database.query<GmailConnectionRow[]>(
      `SELECT id, user_email, provider, mailbox_email, watch_label_id, watch_label_name,
              post_action, processed_label_id, processed_label_name, is_active, sync_cursor,
              last_synced_at, last_error, status, created_at, updated_at
       FROM inbox_email_connections
       WHERE id = $1 AND provider = 'gmail'`,
      [connectionId],
    );
    if (!row) {
      return {
        fetched: 0,
        queued: 0,
        skipped: 0,
        no_attachments: 0,
        failed: 0,
      };
    }
    return this.syncConnectionRow(row);
  }

  async listActiveConnections(): Promise<GmailConnectionRow[]> {
    return this.database.query<GmailConnectionRow[]>(
      `SELECT id, user_email, provider, mailbox_email, watch_label_id, watch_label_name,
              post_action, processed_label_id, processed_label_name, is_active, sync_cursor,
              last_synced_at, last_error, status, created_at, updated_at
       FROM inbox_email_connections
       WHERE provider = 'gmail'
         AND is_active = true
         AND status = 'connected'
         AND watch_label_id IS NOT NULL`,
    );
  }

  private async syncConnectionRow(
    row: GmailConnectionRow,
  ): Promise<GmailSyncSummary> {
    const summary: GmailSyncSummary = {
      fetched: 0,
      queued: 0,
      skipped: 0,
      no_attachments: 0,
      failed: 0,
    };
    const watchLabelId = row.watch_label_id;
    if (!watchLabelId || row.status === 'needs_reauth') {
      return summary;
    }

    try {
      await this.withValidAccessToken(row, async (accessToken, scopes) => {
        let candidateIds: string[] = [];
        let nextCursor: string | null = row.sync_cursor;

        if (!row.sync_cursor) {
          const listRes = await this.mailbox.listMessagesByLabel({
            accessToken,
            labelId: watchLabelId,
            query: INITIAL_SYNC_QUERY,
            maxResults: MAX_MESSAGES_PER_SYNC,
          });
          candidateIds = listRes.messageIds;
          const profile = await this.mailbox.getProfile(accessToken);
          nextCursor = profile.historyId;
        } else {
          const historyRes = await this.mailbox.listHistory({
            accessToken,
            startHistoryId: row.sync_cursor,
            labelId: watchLabelId,
            maxResults: MAX_MESSAGES_PER_SYNC,
          });
          if (historyRes.historyExpired) {
            const fallbackList = await this.mailbox.listMessagesByLabel({
              accessToken,
              labelId: watchLabelId,
              query: INITIAL_SYNC_QUERY,
              maxResults: MAX_MESSAGES_PER_SYNC,
            });
            candidateIds = fallbackList.messageIds;
            const profile = await this.mailbox.getProfile(accessToken);
            nextCursor = profile.historyId;
          } else {
            candidateIds = historyRes.messageIds;
            nextCursor = historyRes.historyId ?? row.sync_cursor;
          }
        }

        const boundedIds = candidateIds.slice(0, MAX_MESSAGES_PER_SYNC);
        summary.fetched = boundedIds.length;

        for (const messageId of boundedIds) {
          const already = await this.database.query<Array<{ id: string }>>(
            `SELECT id FROM inbox_email_sync_logs
             WHERE connection_id = $1 AND provider_message_id = $2`,
            [row.id, messageId],
          );
          if (already.length > 0) {
            summary.skipped++;
            continue;
          }

          await this.processMessage({
            connection: row,
            accessToken,
            scopes,
            messageId,
            watchLabelId,
            summary,
          });
        }

        await this.database.query(
          `UPDATE inbox_email_connections
           SET sync_cursor = $2,
               last_synced_at = now(),
               last_error = NULL,
               status = 'connected',
               updated_at = now()
           WHERE id = $1`,
          [row.id, nextCursor],
        );
      });
    } catch (err) {
      if (!(err instanceof MailboxReauthRequiredError)) {
        const sanitized = sanitizeErrorMessage(err, 'Gmail sync failed.');
        await this.database.query(
          `UPDATE inbox_email_connections
           SET last_error = $2,
               updated_at = now()
           WHERE id = $1`,
          [row.id, sanitized],
        );
      }
      throw err;
    }

    return summary;
  }

  private async processMessage(params: {
    connection: GmailConnectionRow;
    accessToken: string;
    scopes: string[];
    messageId: string;
    watchLabelId: string;
    summary: GmailSyncSummary;
  }): Promise<void> {
    const {
      connection,
      accessToken,
      scopes,
      messageId,
      watchLabelId,
      summary,
    } = params;

    let fromAddress = '';
    let subject: string | null = null;
    let threadId: string | null = null;
    let receivedAt: Date | null = null;

    try {
      const message = await this.mailbox.getMessage({ accessToken, messageId });
      threadId = message.threadId ?? null;
      fromAddress = extractEmailAddress(
        extractHeaderValue(message.payload, 'From'),
      );
      subject =
        extractHeaderValue(message.payload, 'Subject').trim().slice(0, 500) ||
        null;
      receivedAt = parseReceivedAt(message);

      const attachments = collectSupportedAttachments(message.payload);
      if (attachments.length === 0) {
        await this.recordSyncLog({
          connectionId: connection.id,
          userEmail: connection.user_email,
          providerMessageId: messageId,
          threadId,
          fromAddress,
          subject,
          receivedAt,
          status: 'no_attachments',
          attachmentCount: 0,
          receiptUploadIds: [],
          errorMessage: null,
        });
        summary.no_attachments++;
        return;
      }

      const uploadIds: string[] = [];
      for (const part of attachments) {
        if (typeof part.size === 'number' && part.size > MAX_ATTACHMENT_BYTES) {
          this.logger.warn(
            `Skipping oversized Gmail attachment (${part.size} bytes) on message ${messageId}`,
          );
          continue;
        }
        const bytes = part.attachmentId
          ? await this.mailbox.getAttachment({
              accessToken,
              messageId,
              attachmentId: part.attachmentId,
            })
          : part.inlineData
          ? decodeBase64Url(part.inlineData)
          : null;
        if (
          !bytes ||
          bytes.length === 0 ||
          bytes.length > MAX_ATTACHMENT_BYTES
        ) {
          continue;
        }

        const idempotencyKey = `gmail:${connection.id}:${messageId}:${part.partKey}`;
        const uploadId = deterministicUuid(idempotencyKey);
        const created = await this.receiptUploads.upload(
          uploadId,
          bytes,
          connection.user_email,
        );
        if (created?.id) {
          uploadIds.push(created.id);
        }
      }

      if (uploadIds.length === 0) {
        await this.recordSyncLog({
          connectionId: connection.id,
          userEmail: connection.user_email,
          providerMessageId: messageId,
          threadId,
          fromAddress,
          subject,
          receivedAt,
          status: 'no_attachments',
          attachmentCount: 0,
          receiptUploadIds: [],
          errorMessage: 'No valid attachments could be queued.',
        });
        summary.no_attachments++;
        return;
      }

      await this.recordSyncLog({
        connectionId: connection.id,
        userEmail: connection.user_email,
        providerMessageId: messageId,
        threadId,
        fromAddress,
        subject,
        receivedAt,
        status: 'queued',
        attachmentCount: uploadIds.length,
        receiptUploadIds: uploadIds,
        errorMessage: null,
      });
      summary.queued++;

      if (connection.post_action !== 'keep' && hasGmailModifyScope(scopes)) {
        const addLabelIds =
          connection.post_action === 'add_processed_label' &&
          connection.processed_label_id
            ? [connection.processed_label_id]
            : undefined;
        const removeLabelIds =
          connection.post_action === 'remove_watch_label'
            ? [watchLabelId]
            : undefined;
        if (addLabelIds || removeLabelIds) {
          await this.mailbox
            .modifyMessageLabels({
              accessToken,
              messageId,
              addLabelIds,
              removeLabelIds,
            })
            .catch((err) => {
              this.logger.warn(
                `Post-action label update failed for message ${messageId}: ${sanitizeErrorMessage(
                  err,
                  'modify_failed',
                )}`,
              );
            });
        }
      }
    } catch (err) {
      if (err instanceof MailboxReauthRequiredError) {
        throw err;
      }
      await this.recordSyncLog({
        connectionId: connection.id,
        userEmail: connection.user_email,
        providerMessageId: messageId,
        threadId,
        fromAddress,
        subject,
        receivedAt,
        status: 'failed',
        attachmentCount: 0,
        receiptUploadIds: [],
        errorMessage: sanitizeErrorMessage(err, 'Failed to sync message.'),
      });
      summary.failed++;
    }
  }

  private async recordSyncLog(entry: {
    connectionId: string;
    userEmail: string;
    providerMessageId: string;
    threadId: string | null;
    fromAddress: string;
    subject: string | null;
    receivedAt: Date | null;
    status: MailboxSyncLogStatus;
    attachmentCount: number;
    receiptUploadIds: string[];
    errorMessage: string | null;
  }): Promise<void> {
    await this.database.query(
      `INSERT INTO inbox_email_sync_logs
        (connection_id, user_email, provider, provider_message_id, thread_id,
         from_address, subject, received_at, status, attachment_count,
         receipt_upload_ids, error_message)
       VALUES ($1, $2, 'gmail', $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11)
       ON CONFLICT (connection_id, provider_message_id) DO NOTHING`,
      [
        entry.connectionId,
        entry.userEmail,
        entry.providerMessageId,
        entry.threadId,
        entry.fromAddress || 'unknown',
        entry.subject,
        entry.receivedAt,
        entry.status,
        entry.attachmentCount,
        entry.receiptUploadIds,
        entry.errorMessage,
      ],
    );
  }

  async listLogs(userEmail: string, limit = 25): Promise<GmailSyncLogRecord[]> {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const rows = await this.database.query(
      `SELECT id, provider_message_id, thread_id, from_address, subject,
              received_at, status, attachment_count, receipt_upload_ids,
              error_message, synced_at
       FROM inbox_email_sync_logs
       WHERE user_email = $1 AND provider = 'gmail'
       ORDER BY synced_at DESC
       LIMIT $2`,
      [normalizeUserEmail(userEmail), safeLimit],
    );
    return rows.map((row: any) => ({
      id: row.id,
      provider_message_id: row.provider_message_id,
      thread_id: row.thread_id ?? null,
      from_address: row.from_address,
      subject: row.subject ?? null,
      received_at: row.received_at
        ? new Date(row.received_at).toISOString()
        : null,
      status: row.status,
      attachment_count: Number(row.attachment_count ?? 0),
      receipt_upload_ids: Array.isArray(row.receipt_upload_ids)
        ? row.receipt_upload_ids
        : [],
      error_message: row.error_message ?? null,
      synced_at: new Date(row.synced_at).toISOString(),
    }));
  }

  async disconnect(userEmail: string): Promise<{ disconnected: true }> {
    const normEmail = normalizeUserEmail(userEmail);
    const cred = await this.vaultService
      .getCredential<StoredGmailTokens>(normEmail, 'gmail')
      .catch(() => null);
    if (cred?.payload?.refresh_token) {
      await this.mailbox
        .revokeToken(cred.payload.refresh_token)
        .catch(() => undefined);
    } else if (cred?.payload?.access_token) {
      await this.mailbox
        .revokeToken(cred.payload.access_token)
        .catch(() => undefined);
    }

    await this.vaultService.deleteCredential(normEmail, 'gmail');
    await this.database.query(
      `DELETE FROM inbox_email_connections
       WHERE user_email = $1 AND provider = 'gmail'`,
      [normEmail],
    );
    this.lastManualSyncAt.delete(normEmail);
    return { disconnected: true };
  }
}
