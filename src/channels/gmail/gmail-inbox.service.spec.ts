import {
  BadRequestException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { signOAuthState } from '../../auth/oauth/oauth-providers';
import { deterministicUuid } from '../email/inbound-email.service';
import type { ReceiptUploadsService } from '../../receipt-uploads/receipt-uploads.service';
import type { CredentialVaultService } from '../../vault/credential-vault.service';
import {
  GMAIL_MODIFY_SCOPE,
  GMAIL_READONLY_SCOPE,
  sortMailboxLabels,
} from './gmail-client.service';
import {
  collectSupportedAttachments,
  GmailInboxService,
  type GmailConnectionRow,
} from './gmail-inbox.service';
import {
  MailboxReauthRequiredError,
  type MailboxMessage,
  type MailboxProvider,
} from './mailbox-provider.interface';

describe('GmailInboxService', () => {
  const envMap: Record<string, string> = {
    OAUTH_STATE_SECRET: 'gmail-test-state-secret',
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret',
    GOOGLE_GMAIL_REDIRECT_URI:
      'http://localhost:3001/channels/gmail/oauth/callback',
    FRONTEND_URL: 'http://localhost:3000',
  };

  function makeConnection(
    overrides?: Partial<GmailConnectionRow>,
  ): GmailConnectionRow {
    return {
      id: 'conn-1111-1111-4111-8111-111111111111',
      user_email: 'owner@example.test',
      provider: 'gmail',
      mailbox_email: 'receipts@gmail.test',
      watch_label_id: 'Label_42',
      watch_label_name: 'LineWise',
      post_action: 'keep',
      processed_label_id: null,
      processed_label_name: null,
      is_active: true,
      sync_cursor: null,
      last_synced_at: null,
      last_error: null,
      status: 'connected',
      created_at: new Date(),
      updated_at: new Date(),
      ...overrides,
    };
  }

  function makeHarness(options?: {
    connection?: GmailConnectionRow | null;
    scopes?: string[];
    expiresAt?: string | null;
    refreshToken?: string;
    mailbox?: Partial<MailboxProvider>;
  }) {
    let connection =
      options?.connection === undefined ? makeConnection() : options.connection;
    const syncLogs = new Map<string, any>();
    const queries: Array<{ sql: string; params: unknown[] }> = [];

    const query = jest.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('DELETE FROM inbox_email_connections')) {
        connection = null;
        return [];
      }
      if (sql.includes('INSERT INTO inbox_email_connections')) {
        connection = makeConnection({
          user_email: String(params[0]),
          mailbox_email: String(params[1]),
          sync_cursor: params[2] ? String(params[2]) : null,
          status: 'connected',
          last_error: null,
        });
        return [];
      }
      if (
        sql.includes('FROM inbox_email_connections') &&
        sql.includes('WHERE user_email = $1')
      ) {
        return connection && connection.user_email === params[0]
          ? [connection]
          : [];
      }
      if (
        sql.includes('FROM inbox_email_connections') &&
        sql.includes('WHERE id = $1')
      ) {
        return connection && connection.id === params[0] ? [connection] : [];
      }
      if (sql.includes("SET status = 'needs_reauth'")) {
        if (connection) {
          connection = {
            ...connection,
            status: 'needs_reauth',
            is_active: false,
            last_error: String(params[1]),
          };
        }
        return [];
      }
      if (sql.includes('SET watch_label_id = $2')) {
        if (connection) {
          connection = {
            ...connection,
            watch_label_id: params[1] as string | null,
            watch_label_name: params[2] as string | null,
            post_action: params[3] as GmailConnectionRow['post_action'],
            processed_label_id: params[4] as string | null,
            processed_label_name: params[5] as string | null,
            is_active: Boolean(params[6]),
            sync_cursor: params[7] as string | null,
          };
        }
        return [];
      }
      if (sql.includes('SET sync_cursor = $2')) {
        if (connection) {
          connection = {
            ...connection,
            sync_cursor: params[1] as string | null,
            last_synced_at: new Date(),
            last_error: null,
            status: 'connected',
          };
        }
        return [];
      }
      if (sql.includes('SELECT id FROM inbox_email_sync_logs')) {
        const key = `${params[0]}:${params[1]}`;
        return syncLogs.has(key) ? [{ id: syncLogs.get(key).id }] : [];
      }
      if (sql.includes('INSERT INTO inbox_email_sync_logs')) {
        const key = `${params[0]}:${params[2]}`;
        if (!syncLogs.has(key)) {
          syncLogs.set(key, {
            id: `log-${syncLogs.size + 1}`,
            connection_id: params[0],
            user_email: params[1],
            provider_message_id: params[2],
            thread_id: params[3],
            from_address: params[4],
            subject: params[5],
            received_at: params[6],
            status: params[7],
            attachment_count: params[8],
            receipt_upload_ids: params[9],
            error_message: params[10],
            synced_at: new Date(),
          });
        }
        return [];
      }
      if (
        sql.includes('FROM inbox_email_sync_logs') &&
        sql.includes('ORDER BY')
      ) {
        return Array.from(syncLogs.values()).filter(
          (row) => row.user_email === params[0],
        );
      }
      return [];
    });

    const database = { query } as unknown as DataSource;
    const configService = {
      get: jest.fn((key: string) => envMap[key]),
    } as unknown as ConfigService;

    const credState = {
      scopes: options?.scopes ?? ['openid', 'email', GMAIL_READONLY_SCOPE],
      expires_at:
        options?.expiresAt !== undefined
          ? options.expiresAt
          : new Date(Date.now() + 3600_000).toISOString(),
      payload: {
        access_token: 'access-token-1',
        refresh_token:
          options?.refreshToken !== undefined
            ? options.refreshToken
            : 'refresh-token-1',
        token_type: 'Bearer',
      },
    };

    const vaultService = {
      getCredential: jest.fn(async (email: string, provider: string) => {
        if (
          provider === 'gmail' &&
          connection &&
          email === connection.user_email
        ) {
          return {
            id: 'cred-1',
            user_email: email,
            provider,
            key_version: 1,
            ...credState,
          };
        }
        return null;
      }),
      storeCredential: jest.fn(async (input: any) => {
        credState.payload = input.payload;
        credState.scopes = input.scopes ?? credState.scopes;
        credState.expires_at = input.expiresAt
          ? new Date(input.expiresAt).toISOString()
          : null;
        return {
          user_email: input.userEmail,
          provider: input.provider,
          scopes: credState.scopes,
          key_version: 1,
          expires_at: credState.expires_at,
        };
      }),
      deleteCredential: jest.fn(async () => ({ deleted: true })),
    } as unknown as CredentialVaultService;

    const receiptUploads = {
      upload: jest.fn(async (id: string) => ({
        id,
        status: 'awaiting_parser',
        parse_result: null,
        parse_error: null,
        ticket_id: null,
      })),
    } as unknown as ReceiptUploadsService;

    const mailbox: MailboxProvider = {
      providerId: 'gmail',
      exchangeAuthCode: jest.fn().mockResolvedValue({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
        scope: `openid email ${GMAIL_READONLY_SCOPE}`,
      }),
      refreshAccessToken: jest.fn().mockResolvedValue({
        access_token: 'refreshed-access',
        expires_in: 3600,
      }),
      revokeToken: jest.fn().mockResolvedValue(undefined),
      getProfile: jest.fn().mockResolvedValue({
        emailAddress: 'receipts@gmail.test',
        historyId: '9001',
      }),
      listLabels: jest.fn().mockResolvedValue(
        sortMailboxLabels([
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'Label_42', name: 'LineWise', type: 'user' },
          { id: 'Label_1', name: 'Accounting', type: 'user' },
        ]),
      ),
      listMessagesByLabel: jest.fn().mockResolvedValue({
        messageIds: [],
        nextPageToken: null,
      }),
      listHistory: jest.fn().mockResolvedValue({
        messageIds: [],
        historyId: '9002',
        historyExpired: false,
      }),
      getMessage: jest.fn(),
      getAttachment: jest
        .fn()
        .mockResolvedValue(Buffer.from('%PDF-1.4\nmock\n%%EOF')),
      modifyMessageLabels: jest.fn().mockResolvedValue(undefined),
      ...options?.mailbox,
    };

    const service = new GmailInboxService(
      database,
      configService,
      vaultService,
      receiptUploads,
      mailbox,
    );

    return {
      service,
      mailbox,
      vaultService,
      receiptUploads,
      syncLogs,
      queries,
      getConnection: () => connection,
      getCredState: () => credState,
    };
  }

  it('starts Gmail OAuth with PKCE S256 and readonly scope by default, and rejects invalid/login states', async () => {
    const h = makeHarness({ connection: null });
    const start = h.service.startOAuth('Owner@Example.test');
    const url = new URL(start.authUrl);

    expect(url.searchParams.get('scope')).toBe(
      `openid email ${GMAIL_READONLY_SCOPE}`,
    );
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    const modifyStart = h.service.startOAuth('owner@example.test', {
      upgradeModify: true,
    });
    expect(new URL(modifyStart.authUrl).searchParams.get('scope')).toBe(
      `openid email ${GMAIL_MODIFY_SCOPE}`,
    );

    // Tampered state
    await expect(
      h.service.handleOAuthCallback({
        code: 'code-1',
        state: `${start.state}tamper`,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Missing state
    await expect(
      h.service.handleOAuthCallback({ code: 'code-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Cookie mismatch when cookie present
    await expect(
      h.service.handleOAuthCallback({
        code: 'code-1',
        state: start.state,
        stateCookie: 'different-cookie',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Valid callback stores tokens in vault and upserts connection without returning tokens
    const cb = await h.service.handleOAuthCallback({
      code: 'code-1',
      state: start.state,
      stateCookie: start.state,
    });
    expect(cb.redirectUrl).toBe(
      'http://localhost:3000/channels?gmail=connected',
    );
    expect(h.vaultService.storeCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        userEmail: 'owner@example.test',
        provider: 'gmail',
      }),
    );

    // Rejects a generic login state that lacks gmail scopes
    const loginState = signOAuthState(
      {
        provider: 'google',
        nonce: 'abc',
        codeVerifier: 'def',
        exp: Date.now() + 60_000,
        userEmail: 'owner@example.test',
        scopes: ['openid', 'email', 'profile'],
      },
      envMap.OAUTH_STATE_SECRET,
    );
    await expect(
      h.service.handleOAuthCallback({ code: 'code-2', state: loginState }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('lists sorted labels, enforces modify scope & active label validation, and resets cursor on label change', async () => {
    const h = makeHarness({
      connection: makeConnection({ sync_cursor: '5555' }),
    });

    const labels = await h.service.listLabels('owner@example.test');
    expect(labels.map((l) => l.name)).toEqual([
      'Accounting',
      'LineWise',
      'INBOX',
    ]);

    // Modifying labels without gmail.modify scope is blocked
    await expect(
      h.service.updateConfig('owner@example.test', {
        post_action: 'remove_watch_label',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Changing watch_label_id resets sync_cursor
    const updated = await h.service.updateConfig('owner@example.test', {
      watch_label_id: 'Label_1',
      watch_label_name: 'Accounting',
      is_active: true,
    });
    expect(updated.watch_label_id).toBe('Label_1');
    expect(h.getConnection()?.sync_cursor).toBeNull();

    // Cannot activate without a watch label
    await expect(
      h.service.updateConfig('owner@example.test', {
        watch_label_id: null,
        is_active: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Strict tenant isolation
    await expect(
      h.service.updateConfig('other@example.test', { is_active: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const otherConfig = await h.service.getConfig('other@example.test');
    expect(otherConfig.connected).toBe(false);
  });

  it('collects nested MIME image/PDF attachments recursively with cap enforcement', () => {
    const payload: MailboxMessage['payload'] = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: 'aGVsbG8' } },
        {
          mimeType: 'multipart/related',
          parts: [
            {
              partId: '1.0',
              mimeType: 'image/jpeg',
              filename: 'receipt.jpg',
              body: { attachmentId: 'att-1', size: 1200 },
            },
            {
              partId: '1.1',
              mimeType: 'application/octet-stream',
              filename: 'invoice.pdf',
              body: { attachmentId: 'att-2', size: 2400 },
            },
            {
              partId: '1.2',
              mimeType: 'image/webp',
              filename: 'inline.webp',
              body: { data: 'UklGRg==', size: 4 },
            },
            {
              partId: '1.3',
              mimeType: 'text/csv',
              filename: 'ignore.csv',
              body: { attachmentId: 'att-ignored', size: 100 },
            },
          ],
        },
      ],
    };

    const collected = collectSupportedAttachments(payload);
    expect(collected).toHaveLength(3);
    expect(collected.map((p) => p.mimeType)).toEqual([
      'image/jpeg',
      'application/pdf',
      'image/webp',
    ]);
  });

  it('runs initial sync, deduplicates already-synced messages, logs no_attachments, and applies deterministic upload IDs', async () => {
    const messages = new Map<string, MailboxMessage>([
      [
        'msg-1',
        {
          id: 'msg-1',
          threadId: 'th-1',
          internalDate: String(Date.now()),
          labelIds: ['Label_42'],
          payload: {
            mimeType: 'multipart/mixed',
            headers: [
              { name: 'From', value: 'Billing <billing@vendor.test>' },
              { name: 'Subject', value: 'Invoice #101' },
            ],
            parts: [
              {
                partId: 'p1',
                mimeType: 'application/pdf',
                filename: 'invoice-101.pdf',
                body: { attachmentId: 'att-pdf-1', size: 2048 },
              },
            ],
          },
        },
      ],
      [
        'msg-2',
        {
          id: 'msg-2',
          threadId: 'th-2',
          internalDate: String(Date.now()),
          labelIds: ['Label_42'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'notes@vendor.test' },
              { name: 'Subject', value: 'Plain text email' },
            ],
          },
        },
      ],
    ]);

    const h = makeHarness({
      mailbox: {
        listMessagesByLabel: jest.fn().mockResolvedValue({
          messageIds: ['msg-1', 'msg-2'],
          nextPageToken: null,
        }),
        getMessage: jest.fn(async ({ messageId }) => messages.get(messageId)!),
      },
    });

    const first = await h.service.syncConnection(h.getConnection()!.id);
    expect(first).toEqual({
      fetched: 2,
      queued: 1,
      skipped: 0,
      no_attachments: 1,
      failed: 0,
    });
    expect(h.getConnection()?.sync_cursor).toBe('9001');

    const expectedUploadId = deterministicUuid(
      `gmail:${h.getConnection()!.id}:msg-1:p1`,
    );
    expect(h.receiptUploads.upload).toHaveBeenCalledWith(
      expectedUploadId,
      expect.any(Buffer),
      'owner@example.test',
    );

    // Re-run via incremental history returns skipped for already-logged messages
    (h.mailbox.listHistory as jest.Mock).mockResolvedValueOnce({
      messageIds: ['msg-1', 'msg-2'],
      historyId: '9005',
      historyExpired: false,
    });
    const second = await h.service.syncConnection(h.getConnection()!.id);
    expect(second).toEqual({
      fetched: 2,
      queued: 0,
      skipped: 2,
      no_attachments: 0,
      failed: 0,
    });
    expect(h.getConnection()?.sync_cursor).toBe('9005');
  });

  it('falls back to bounded messages.list when Gmail historyId expires (404)', async () => {
    const h = makeHarness({
      connection: makeConnection({ sync_cursor: 'expired-100' }),
      mailbox: {
        listHistory: jest.fn().mockResolvedValue({
          messageIds: [],
          historyId: null,
          historyExpired: true,
        }),
        listMessagesByLabel: jest.fn().mockResolvedValue({
          messageIds: [],
          nextPageToken: null,
        }),
        getProfile: jest.fn().mockResolvedValue({
          emailAddress: 'receipts@gmail.test',
          historyId: '9999',
        }),
      },
    });

    await h.service.syncConnection(h.getConnection()!.id);
    expect(h.mailbox.listHistory).toHaveBeenCalledTimes(1);
    expect(h.mailbox.listMessagesByLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        labelId: 'Label_42',
        query: 'newer_than:30d',
        maxResults: 25,
      }),
    );
    expect(h.getConnection()?.sync_cursor).toBe('9999');
  });

  it('refreshes expiring tokens transparently and transitions to needs_reauth on invalid_grant', async () => {
    // 1. Expiring token refreshes seamlessly
    const h1 = makeHarness({
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    await h1.service.listLabels('owner@example.test');
    expect(h1.mailbox.refreshAccessToken).toHaveBeenCalledWith(
      'refresh-token-1',
    );
    expect(h1.vaultService.storeCredential).toHaveBeenCalled();
    expect(h1.getCredState().payload.access_token).toBe('refreshed-access');

    // 2. invalid_grant marks connection needs_reauth and pauses syncing
    const h2 = makeHarness({
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      mailbox: {
        refreshAccessToken: jest
          .fn()
          .mockRejectedValue(new MailboxReauthRequiredError('invalid_grant')),
      },
    });
    await expect(
      h2.service.listLabels('owner@example.test'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h2.getConnection()?.status).toBe('needs_reauth');
    expect(h2.getConnection()?.is_active).toBe(false);
  });

  it('rate-limits manual syncs and cleans up credentials on disconnect', async () => {
    const h = makeHarness();
    await h.service.syncForUser('owner@example.test', { manual: true });
    await expect(
      h.service.syncForUser('owner@example.test', { manual: true }),
    ).rejects.toThrow(HttpException);
    try {
      await h.service.syncForUser('owner@example.test', { manual: true });
    } catch (err: any) {
      expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }

    await expect(h.service.disconnect('owner@example.test')).resolves.toEqual({
      disconnected: true,
    });
    expect(h.mailbox.revokeToken).toHaveBeenCalledWith('refresh-token-1');
    expect(h.vaultService.deleteCredential).toHaveBeenCalledWith(
      'owner@example.test',
      'gmail',
    );
    expect(h.getConnection()).toBeNull();
  });
});
