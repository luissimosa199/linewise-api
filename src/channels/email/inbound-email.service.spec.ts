import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { AttachmentData, EmailReceivedEvent } from 'resend';
import {
  deterministicUuid,
  extractEmailAddress,
  InboundEmailService,
  isSenderAllowed,
  normalizeAllowedSenders,
  parseInboundRecipient,
  type ResendInboundAdapter,
} from './inbound-email.service';

type ChannelRow = {
  id: string;
  user_email: string;
  local_part: string;
  allow_any_sender: boolean;
  allowed_senders: string[];
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
};

type LogRow = {
  id: string;
  user_email: string;
  resend_email_id: string;
  from_address: string;
  to_address: string;
  sub_address_tag: string | null;
  subject: string | null;
  status: string;
  attachment_count: number;
  receipt_upload_ids: string[];
  error_message: string | null;
  received_at: Date;
};

function createFakeDb() {
  const channels: ChannelRow[] = [];
  const logs: LogRow[] = [];

  const query = jest.fn(async (sql: string, params: any[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (
      normalized.startsWith(
        'SELECT id, local_part, allow_any_sender, allowed_senders, is_active, created_at, updated_at FROM inbound_email_channels WHERE user_email = $1',
      )
    ) {
      return channels.filter((c) => c.user_email === params[0]);
    }

    if (normalized.startsWith('INSERT INTO inbound_email_channels')) {
      const [userEmail, localPart, allowedSenders] = params;
      if (!channels.some((c) => c.user_email === userEmail)) {
        const now = new Date();
        channels.push({
          id: deterministicUuid(`ch:${userEmail}`),
          user_email: userEmail,
          local_part: localPart,
          allow_any_sender: false,
          allowed_senders: allowedSenders ?? [],
          is_active: true,
          created_at: now,
          updated_at: now,
        });
      }
      return [];
    }

    if (normalized.startsWith('UPDATE inbound_email_channels')) {
      const [userEmail, allowAny, allowedSenders, isActive] = params;
      const found = channels.find((c) => c.user_email === userEmail);
      if (!found) return [];
      found.allow_any_sender = allowAny;
      found.allowed_senders = allowedSenders;
      found.is_active = isActive;
      found.updated_at = new Date();
      return [found];
    }

    if (
      normalized.startsWith(
        'SELECT user_email, allow_any_sender, allowed_senders, is_active FROM inbound_email_channels WHERE local_part = $1',
      )
    ) {
      return channels.filter((c) => c.local_part === params[0]);
    }

    if (
      normalized.startsWith(
        'SELECT id, status, receipt_upload_ids FROM inbound_email_logs WHERE resend_email_id = $1',
      )
    ) {
      return logs.filter((l) => l.resend_email_id === params[0]);
    }

    if (normalized.startsWith('INSERT INTO inbound_email_logs')) {
      const [
        userEmail,
        resendEmailId,
        fromAddress,
        toAddress,
        subAddressTag,
        subject,
        status,
        attachmentCount,
        receiptUploadIds,
        errorMessage,
      ] = params;
      if (!logs.some((l) => l.resend_email_id === resendEmailId)) {
        logs.push({
          id: deterministicUuid(`log:${resendEmailId}`),
          user_email: userEmail,
          resend_email_id: resendEmailId,
          from_address: fromAddress,
          to_address: toAddress,
          sub_address_tag: subAddressTag,
          subject,
          status,
          attachment_count: attachmentCount,
          receipt_upload_ids: receiptUploadIds,
          error_message: errorMessage,
          received_at: new Date(),
        });
      }
      return [];
    }

    if (normalized.includes('FROM inbound_email_logs WHERE user_email = $1')) {
      const [userEmail, limit] = params;
      return logs
        .filter((l) => l.user_email === userEmail)
        .sort((a, b) => b.received_at.getTime() - a.received_at.getTime())
        .slice(0, limit);
    }

    throw new Error(`Unhandled SQL in test fake: ${normalized}`);
  });

  return { query, channels, logs };
}

function makeReceivedEvent(
  overrides: Partial<EmailReceivedEvent['data']> = {},
): EmailReceivedEvent {
  return {
    type: 'email.received',
    created_at: '2026-12-20T18:00:00Z',
    data: {
      email_id: 'em_001',
      created_at: '2026-12-20T18:00:00Z',
      from: 'Billing <billing@acme.com>',
      to: ['acme-1234@in.linewise.app'],
      bcc: [],
      cc: [],
      received_for: ['acme-1234@in.linewise.app'],
      message_id: '<msg-1@acme.com>',
      subject: 'Invoice #1042',
      attachments: [],
      ...overrides,
    },
  };
}

describe('InboundEmailService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      INBOUND_EMAIL_DOMAIN: 'in.linewise.app',
      RESEND_WEBHOOK_SECRET: 'whsec_test_secret',
      RESEND_API_KEY: 're_test_key',
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('parses recipients, sub-address tags, and sender allowlist rules', () => {
    expect(extractEmailAddress('Vendor <Billing@Acme.COM>')).toBe(
      'billing@acme.com',
    );
    expect(
      parseInboundRecipient(
        ['other@example.com', 'Luis-ab12+travel@in.linewise.app'],
        'in.linewise.app',
      ),
    ).toEqual({
      toAddress: 'luis-ab12+travel@in.linewise.app',
      localPart: 'luis-ab12',
      subAddressTag: 'travel',
    });

    expect(isSenderAllowed('billing@acme.com', false, ['@acme.com'])).toBe(
      true,
    );
    expect(isSenderAllowed('billing@other.com', false, ['@acme.com'])).toBe(
      false,
    );
    expect(isSenderAllowed('anyone@other.com', true, [])).toBe(true);

    expect(
      normalizeAllowedSenders([
        '  USER@Acme.com ',
        '@Acme.com',
        'user@acme.com',
      ]),
    ).toEqual(['user@acme.com', '@acme.com']);
    expect(() => normalizeAllowedSenders(['not-an-email'])).toThrow(
      BadRequestException,
    );
  });

  it('rejects missing or invalid Svix webhook signatures', async () => {
    const db = createFakeDb();
    const uploadMock = jest.fn();
    const adapter: ResendInboundAdapter = {
      verifyWebhook: jest.fn(() => {
        throw new Error('bad signature');
      }),
      listReceivingAttachments: jest.fn(),
      downloadAttachment: jest.fn(),
    };
    const service = new InboundEmailService(
      db as any,
      { upload: uploadMock } as any,
      adapter,
    );

    await expect(service.handleResendWebhook('{}', {})).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.handleResendWebhook('{}', {
        id: 'msg_1',
        timestamp: '123',
        signature: 'v1,invalid',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('ingests image and multi-page PDF attachments, enforces idempotency, and records sub-address tags', async () => {
    const db = createFakeDb();
    const uploadMock = jest.fn(async (id: string) => ({
      id,
      status: 'awaiting_parser',
      parse_result: null,
      parse_error: null,
      ticket_id: null,
    }));

    const event = makeReceivedEvent({
      email_id: 'em_pdf_and_img',
      from: 'Accounts <ap@vendor.io>',
      received_for: [],
      to: [],
    });

    const attachments: AttachmentData[] = [
      {
        id: 'att_img',
        filename: 'receipt.jpg',
        size: 1024,
        content_type: 'image/jpeg',
        content_disposition: 'attachment',
        download_url: 'https://resend.test/att_img',
        expires_at: '2026-12-20T19:00:00Z',
      },
      {
        id: 'att_pdf',
        filename: 'invoice.pdf',
        size: 4096,
        content_type: 'application/pdf',
        content_disposition: 'attachment',
        download_url: 'https://resend.test/att_pdf',
        expires_at: '2026-12-20T19:00:00Z',
      },
      {
        id: 'att_txt',
        filename: 'notes.txt',
        size: 120,
        content_type: 'text/plain',
        content_disposition: 'attachment',
        download_url: 'https://resend.test/att_txt',
        expires_at: '2026-12-20T19:00:00Z',
      },
    ];

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const pdfBytes = Buffer.from('%PDF-1.4 mock');
    const rasterizeMock = jest.fn(async () => [
      { pageNumber: 1, buffer: jpegBytes },
      { pageNumber: 2, buffer: jpegBytes },
    ]);

    const adapter: ResendInboundAdapter = {
      verifyWebhook: jest.fn(() => event),
      listReceivingAttachments: jest.fn(async () => attachments),
      downloadAttachment: jest.fn(async (url: string) =>
        url.endsWith('att_pdf') ? pdfBytes : jpegBytes,
      ),
    };

    const service = new InboundEmailService(
      db as any,
      { upload: uploadMock } as any,
      adapter,
      rasterizeMock,
    );

    const cfg = await service.getOrCreateConfig('owner@company.com');
    await service.updateConfig('owner@company.com', {
      allowed_senders: ['@vendor.io'],
    });
    event.data.to = [`${cfg.local_part}+utilities@in.linewise.app`];

    const first = await service.handleResendWebhook('{"raw":true}', {
      id: 'svix_1',
      timestamp: '1700000000',
      signature: 'v1,ok',
    });

    expect(first.status).toBe('queued');
    expect(first.receipt_upload_ids).toHaveLength(3);
    expect(uploadMock).toHaveBeenCalledTimes(3);
    expect(rasterizeMock).toHaveBeenCalledTimes(1);

    const logs = await service.listLogs('owner@company.com');
    expect(logs).toHaveLength(1);
    expect(logs[0].sub_address_tag).toBe('utilities');
    expect(logs[0].attachment_count).toBe(2);
    expect(logs[0].receipt_upload_ids).toHaveLength(3);

    // Tenant isolation: another user sees zero logs
    expect(await service.listLogs('other@company.com')).toEqual([]);

    // Idempotent duplicate delivery does not re-ingest
    const second = await service.handleResendWebhook('{"raw":true}', {
      id: 'svix_1',
      timestamp: '1700000000',
      signature: 'v1,ok',
    });
    expect(second.status).toBe('duplicate_ignored');
    expect(uploadMock).toHaveBeenCalledTimes(3);
  });

  it('logs rejected_allowlist and no_attachments without invoking extraction', async () => {
    const db = createFakeDb();
    const uploadMock = jest.fn();
    let currentEvent = makeReceivedEvent({ email_id: 'em_blocked' });

    const adapter: ResendInboundAdapter = {
      verifyWebhook: jest.fn(() => currentEvent),
      listReceivingAttachments: jest.fn(async () => []),
      downloadAttachment: jest.fn(),
    };

    const service = new InboundEmailService(
      db as any,
      { upload: uploadMock } as any,
      adapter,
    );

    const cfg = await service.getOrCreateConfig('owner@company.com');
    currentEvent = makeReceivedEvent({
      email_id: 'em_blocked',
      from: 'spammer@bad.org',
      received_for: [`${cfg.local_part}@in.linewise.app`],
    });

    const blocked = await service.handleResendWebhook('{}', {
      id: 'svix_2',
      timestamp: '1700000001',
      signature: 'v1,ok',
    });
    expect(blocked.status).toBe('rejected_allowlist');
    expect(uploadMock).not.toHaveBeenCalled();

    currentEvent = makeReceivedEvent({
      email_id: 'em_no_att',
      from: 'owner@company.com',
      received_for: [`${cfg.local_part}@in.linewise.app`],
    });

    const noAtt = await service.handleResendWebhook('{}', {
      id: 'svix_3',
      timestamp: '1700000002',
      signature: 'v1,ok',
    });
    expect(noAtt.status).toBe('no_attachments');
    expect(uploadMock).not.toHaveBeenCalled();
  });
});
