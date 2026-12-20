import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import {
  Resend,
  type AttachmentData,
  type EmailReceivedEvent,
  type WebhookEventPayload,
} from 'resend';
import { DataSource } from 'typeorm';
import { ReceiptUploadsService } from '../../receipt-uploads/receipt-uploads.service';
import { rasterizePdfToJpegs, type RasterizedPdfPage } from './pdf-rasterizer';

export interface InboundEmailChannelConfig {
  id: string;
  address: string;
  local_part: string;
  domain: string;
  allow_any_sender: boolean;
  allowed_senders: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface UpdateInboundEmailConfigInput {
  allow_any_sender?: boolean;
  allowed_senders?: string[];
  is_active?: boolean;
}

export interface InboundEmailLogRecord {
  id: string;
  resend_email_id: string;
  from_address: string;
  to_address: string;
  sub_address_tag: string | null;
  subject: string | null;
  status: 'queued' | 'rejected_allowlist' | 'no_attachments' | 'failed';
  attachment_count: number;
  receipt_upload_ids: string[];
  error_message: string | null;
  received_at: string;
}

export interface SvixHeaders {
  id?: string;
  timestamp?: string;
  signature?: string;
}

export interface ResendInboundAdapter {
  verifyWebhook(
    payload: string,
    headers: { id: string; timestamp: string; signature: string },
    webhookSecret: string,
  ): WebhookEventPayload;
  listReceivingAttachments(emailId: string): Promise<AttachmentData[]>;
  downloadAttachment(downloadUrl: string, maxBytes: number): Promise<Buffer>;
}

const SUPPORTED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
const PDF_CONTENT_TYPE = 'application/pdf';
const MAX_ATTACHMENTS_PER_EMAIL = 10;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_PAGES_PER_EMAIL = 20;

const EMAIL_RULE_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RULE_PATTERN = /^@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export function extractEmailAddress(raw: string): string {
  const trimmed = (raw ?? '').trim();
  const angleMatch = trimmed.match(/<([^<>]+)>/);
  return (angleMatch ? angleMatch[1] : trimmed).trim().toLowerCase();
}

export function deterministicUuid(seed: string): string {
  const hash = createHash('sha256').update(seed, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function normalizeAllowedSenders(senders: unknown): string[] {
  if (!Array.isArray(senders)) {
    throw new BadRequestException('allowed_senders must be an array.');
  }
  const normalized = new Set<string>();
  for (const entry of senders) {
    if (typeof entry !== 'string') {
      throw new BadRequestException('Each allowed sender must be a string.');
    }
    const clean = entry.trim().toLowerCase();
    if (!clean) continue;
    if (!EMAIL_RULE_PATTERN.test(clean) && !DOMAIN_RULE_PATTERN.test(clean)) {
      throw new BadRequestException(
        `Invalid allowed sender "${entry}". Use an email address (user@domain.com) or domain (@domain.com).`,
      );
    }
    normalized.add(clean);
  }
  if (normalized.size > 200) {
    throw new BadRequestException('At most 200 allowed senders are supported.');
  }
  return Array.from(normalized);
}

export function isSenderAllowed(
  fromAddress: string,
  allowAnySender: boolean,
  allowedSenders: string[],
): boolean {
  if (allowAnySender) return true;
  const bare = extractEmailAddress(fromAddress);
  if (!bare || !bare.includes('@')) return false;
  const domainSuffix = '@' + bare.split('@').pop()!;
  return allowedSenders.some((rule) => {
    const clean = rule.trim().toLowerCase();
    return clean === bare || clean === domainSuffix;
  });
}

export function parseInboundRecipient(
  recipients: string[],
  expectedDomain: string,
): {
  toAddress: string;
  localPart: string;
  subAddressTag: string | null;
} | null {
  const targetDomain = expectedDomain.trim().toLowerCase();
  for (const raw of recipients) {
    const bare = extractEmailAddress(raw);
    const atIndex = bare.lastIndexOf('@');
    if (atIndex <= 0) continue;
    const rawLocal = bare.slice(0, atIndex);
    const domain = bare.slice(atIndex + 1);
    if (domain !== targetDomain) continue;
    const plusIndex = rawLocal.indexOf('+');
    const localPart = plusIndex >= 0 ? rawLocal.slice(0, plusIndex) : rawLocal;
    const subAddressTag =
      plusIndex >= 0 ? rawLocal.slice(plusIndex + 1).trim() || null : null;
    if (!localPart) continue;
    return {
      toAddress: bare,
      localPart,
      subAddressTag,
    };
  }
  return null;
}

function isSupportedAttachment(
  attachment: AttachmentData,
): 'image' | 'pdf' | null {
  const ct = (attachment.content_type ?? '').split(';')[0].trim().toLowerCase();
  const filename = (attachment.filename ?? '').trim().toLowerCase();
  if (SUPPORTED_IMAGE_TYPES.has(ct)) return 'image';
  if (ct === PDF_CONTENT_TYPE) return 'pdf';
  if (ct === 'application/octet-stream' || !ct) {
    if (/\.(jpe?g|png|webp)$/.test(filename)) return 'image';
    if (/\.pdf$/.test(filename)) return 'pdf';
  }
  return null;
}

function buildLocalPartSeed(userEmail: string): string {
  const prefix = (userEmail.split('@')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  const suffix = randomBytes(4).toString('hex');
  return prefix ? `${prefix}-${suffix}` : `lw-${suffix}`;
}

@Injectable()
export class InboundEmailService {
  private readonly logger = new Logger(InboundEmailService.name);
  private readonly adapter: ResendInboundAdapter;
  private readonly rasterizePdf: (
    bytes: Buffer,
    maxPages: number,
  ) => Promise<RasterizedPdfPage[]>;

  constructor(
    @InjectDataSource() private readonly database: DataSource,
    private readonly receiptUploads: ReceiptUploadsService,
    @Optional() adapter?: ResendInboundAdapter,
    @Optional()
    rasterizePdf?: (
      bytes: Buffer,
      maxPages: number,
    ) => Promise<RasterizedPdfPage[]>,
  ) {
    this.adapter = adapter ?? this.createDefaultResendAdapter();
    this.rasterizePdf = rasterizePdf ?? rasterizePdfToJpegs;
  }

  getInboundDomain(): string {
    return (process.env.INBOUND_EMAIL_DOMAIN || 'in.linewise.app')
      .trim()
      .toLowerCase();
  }

  private createDefaultResendAdapter(): ResendInboundAdapter {
    const getClient = () =>
      new Resend(process.env.RESEND_API_KEY || 're_webhook_verify_only');

    return {
      verifyWebhook: (payload, headers, webhookSecret) =>
        getClient().webhooks.verify({ payload, headers, webhookSecret }),
      listReceivingAttachments: async (emailId) => {
        if (!process.env.RESEND_API_KEY) {
          throw new Error('RESEND_API_KEY is not configured.');
        }
        const response = await getClient().emails.receiving.attachments.list({
          emailId,
        });
        if (response.error) {
          throw new Error(
            response.error.message || 'Failed to list Resend attachments.',
          );
        }
        return response.data?.data ?? [];
      },
      downloadAttachment: async (downloadUrl, maxBytes) => {
        const res = await fetch(downloadUrl, {
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) {
          throw new Error(`Attachment download failed with HTTP ${res.status}`);
        }
        const contentLength = Number(res.headers.get('content-length') ?? 0);
        if (contentLength > maxBytes) {
          throw new Error('Attachment exceeds maximum allowed size.');
        }
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > maxBytes) {
          throw new Error('Attachment exceeds maximum allowed size.');
        }
        return bytes;
      },
    };
  }

  private formatConfig(row: {
    id: string;
    local_part: string;
    allow_any_sender: boolean;
    allowed_senders: string[] | null;
    is_active: boolean;
    created_at: Date | string;
    updated_at: Date | string;
  }): InboundEmailChannelConfig {
    const domain = this.getInboundDomain();
    return {
      id: row.id,
      address: `${row.local_part}@${domain}`,
      local_part: row.local_part,
      domain,
      allow_any_sender: Boolean(row.allow_any_sender),
      allowed_senders: Array.isArray(row.allowed_senders)
        ? row.allowed_senders
        : [],
      is_active: Boolean(row.is_active),
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  async getOrCreateConfig(
    userEmail: string,
  ): Promise<InboundEmailChannelConfig> {
    const existing = await this.database.query(
      `SELECT id, local_part, allow_any_sender, allowed_senders, is_active, created_at, updated_at
       FROM inbound_email_channels
       WHERE user_email = $1`,
      [userEmail],
    );
    if (existing.length > 0) {
      return this.formatConfig(existing[0]);
    }

    const localPart = buildLocalPartSeed(userEmail);
    const defaultAllowed = EMAIL_RULE_PATTERN.test(
      userEmail.trim().toLowerCase(),
    )
      ? [userEmail.trim().toLowerCase()]
      : [];

    await this.database.query(
      `INSERT INTO inbound_email_channels (user_email, local_part, allow_any_sender, allowed_senders, is_active)
       VALUES ($1, $2, false, $3::text[], true)
       ON CONFLICT (user_email) DO NOTHING`,
      [userEmail, localPart, defaultAllowed],
    );

    const rows = await this.database.query(
      `SELECT id, local_part, allow_any_sender, allowed_senders, is_active, created_at, updated_at
       FROM inbound_email_channels
       WHERE user_email = $1`,
      [userEmail],
    );
    return this.formatConfig(rows[0]);
  }

  async updateConfig(
    userEmail: string,
    input: UpdateInboundEmailConfigInput,
  ): Promise<InboundEmailChannelConfig> {
    const current = await this.getOrCreateConfig(userEmail);

    const allowAnySender =
      typeof input.allow_any_sender === 'boolean'
        ? input.allow_any_sender
        : current.allow_any_sender;
    const allowedSenders =
      input.allowed_senders !== undefined
        ? normalizeAllowedSenders(input.allowed_senders)
        : current.allowed_senders;
    const isActive =
      typeof input.is_active === 'boolean'
        ? input.is_active
        : current.is_active;

    const rows = await this.database.query(
      `UPDATE inbound_email_channels
       SET allow_any_sender = $2,
           allowed_senders = $3::text[],
           is_active = $4,
           updated_at = now()
       WHERE user_email = $1
       RETURNING id, local_part, allow_any_sender, allowed_senders, is_active, created_at, updated_at`,
      [userEmail, allowAnySender, allowedSenders, isActive],
    );

    return this.formatConfig(rows[0]);
  }

  async listLogs(
    userEmail: string,
    limit = 25,
  ): Promise<InboundEmailLogRecord[]> {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const rows = await this.database.query(
      `SELECT id, resend_email_id, from_address, to_address, sub_address_tag, subject,
              status, attachment_count, receipt_upload_ids, error_message, received_at
       FROM inbound_email_logs
       WHERE user_email = $1
       ORDER BY received_at DESC
       LIMIT $2`,
      [userEmail, safeLimit],
    );
    return rows.map((row: any) => ({
      id: row.id,
      resend_email_id: row.resend_email_id,
      from_address: row.from_address,
      to_address: row.to_address,
      sub_address_tag: row.sub_address_tag ?? null,
      subject: row.subject ?? null,
      status: row.status,
      attachment_count: Number(row.attachment_count ?? 0),
      receipt_upload_ids: Array.isArray(row.receipt_upload_ids)
        ? row.receipt_upload_ids
        : [],
      error_message: row.error_message ?? null,
      received_at: new Date(row.received_at).toISOString(),
    }));
  }

  async handleResendWebhook(
    rawPayload: string,
    headers: SvixHeaders,
  ): Promise<{ ok: true; status: string; receipt_upload_ids?: string[] }> {
    const webhookSecret = (process.env.RESEND_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      throw new ServiceUnavailableException(
        'RESEND_WEBHOOK_SECRET is not configured.',
      );
    }
    if (!headers.id || !headers.timestamp || !headers.signature) {
      throw new UnauthorizedException(
        'Missing Svix webhook signature headers.',
      );
    }

    let event: WebhookEventPayload;
    try {
      event = this.adapter.verifyWebhook(
        rawPayload,
        {
          id: headers.id,
          timestamp: headers.timestamp,
          signature: headers.signature,
        },
        webhookSecret,
      );
    } catch {
      throw new UnauthorizedException('Invalid Resend webhook signature.');
    }

    if (event.type !== 'email.received') {
      return { ok: true, status: 'ignored_event_type' };
    }

    return this.processReceivedEmail(event as EmailReceivedEvent);
  }

  private async processReceivedEmail(
    event: EmailReceivedEvent,
  ): Promise<{ ok: true; status: string; receipt_upload_ids?: string[] }> {
    const { data } = event;
    const emailId = (data?.email_id ?? '').trim();
    if (!emailId) {
      return { ok: true, status: 'ignored_missing_email_id' };
    }

    const existingLog = await this.database.query(
      `SELECT id, status, receipt_upload_ids FROM inbound_email_logs WHERE resend_email_id = $1`,
      [emailId],
    );
    if (existingLog.length > 0) {
      return {
        ok: true,
        status: 'duplicate_ignored',
        receipt_upload_ids: existingLog[0].receipt_upload_ids ?? [],
      };
    }

    const candidates = [
      ...(Array.isArray(data.received_for) ? data.received_for : []),
      ...(Array.isArray(data.to) ? data.to : []),
    ];
    const matchedRecipient = parseInboundRecipient(
      candidates,
      this.getInboundDomain(),
    );
    if (!matchedRecipient) {
      return { ok: true, status: 'ignored_unknown_domain' };
    }

    const channels = await this.database.query(
      `SELECT user_email, allow_any_sender, allowed_senders, is_active
       FROM inbound_email_channels
       WHERE local_part = $1`,
      [matchedRecipient.localPart],
    );
    if (channels.length === 0 || !channels[0].is_active) {
      return { ok: true, status: 'ignored_unknown_channel' };
    }

    const channel = channels[0] as {
      user_email: string;
      allow_any_sender: boolean;
      allowed_senders: string[] | null;
      is_active: boolean;
    };
    const fromAddress = extractEmailAddress(data.from ?? '');
    const subject = (data.subject ?? '').slice(0, 500) || null;

    if (
      !isSenderAllowed(
        fromAddress,
        Boolean(channel.allow_any_sender),
        channel.allowed_senders ?? [],
      )
    ) {
      await this.recordLog({
        userEmail: channel.user_email,
        resendEmailId: emailId,
        fromAddress,
        toAddress: matchedRecipient.toAddress,
        subAddressTag: matchedRecipient.subAddressTag,
        subject,
        status: 'rejected_allowlist',
        attachmentCount: 0,
        receiptUploadIds: [],
        errorMessage: null,
      });
      return { ok: true, status: 'rejected_allowlist' };
    }

    try {
      const attachments = await this.adapter.listReceivingAttachments(emailId);
      const supported = attachments
        .map((attachment) => ({
          attachment,
          kind: isSupportedAttachment(attachment),
        }))
        .filter(
          (
            entry,
          ): entry is { attachment: AttachmentData; kind: 'image' | 'pdf' } =>
            entry.kind !== null,
        )
        .slice(0, MAX_ATTACHMENTS_PER_EMAIL);

      if (supported.length === 0) {
        await this.recordLog({
          userEmail: channel.user_email,
          resendEmailId: emailId,
          fromAddress,
          toAddress: matchedRecipient.toAddress,
          subAddressTag: matchedRecipient.subAddressTag,
          subject,
          status: 'no_attachments',
          attachmentCount: 0,
          receiptUploadIds: [],
          errorMessage: null,
        });
        return { ok: true, status: 'no_attachments' };
      }

      const uploadIds: string[] = [];
      let remainingPages = MAX_PAGES_PER_EMAIL;

      for (const { attachment, kind } of supported) {
        if (remainingPages <= 0) break;
        if (
          typeof attachment.size === 'number' &&
          attachment.size > MAX_ATTACHMENT_BYTES
        ) {
          this.logger.warn(
            `Skipping oversized attachment ${attachment.id} (${attachment.size} bytes) on email ${emailId}`,
          );
          continue;
        }

        const bytes = await this.adapter.downloadAttachment(
          attachment.download_url,
          MAX_ATTACHMENT_BYTES,
        );

        if (kind === 'image') {
          const uploadId = deterministicUuid(
            `resend:${emailId}:${attachment.id}`,
          );
          const created = await this.receiptUploads.upload(
            uploadId,
            bytes,
            channel.user_email,
          );
          if (created?.id) {
            uploadIds.push(created.id);
            remainingPages -= 1;
          }
        } else {
          const pages = await this.rasterizePdf(bytes, remainingPages);
          for (const page of pages) {
            if (remainingPages <= 0) break;
            const uploadId = deterministicUuid(
              `resend:${emailId}:${attachment.id}:p${page.pageNumber}`,
            );
            const created = await this.receiptUploads.upload(
              uploadId,
              page.buffer,
              channel.user_email,
            );
            if (created?.id) {
              uploadIds.push(created.id);
              remainingPages -= 1;
            }
          }
        }
      }

      if (uploadIds.length === 0) {
        await this.recordLog({
          userEmail: channel.user_email,
          resendEmailId: emailId,
          fromAddress,
          toAddress: matchedRecipient.toAddress,
          subAddressTag: matchedRecipient.subAddressTag,
          subject,
          status: 'no_attachments',
          attachmentCount: 0,
          receiptUploadIds: [],
          errorMessage: 'No valid attachments could be queued.',
        });
        return { ok: true, status: 'no_attachments' };
      }

      await this.recordLog({
        userEmail: channel.user_email,
        resendEmailId: emailId,
        fromAddress,
        toAddress: matchedRecipient.toAddress,
        subAddressTag: matchedRecipient.subAddressTag,
        subject,
        status: 'queued',
        attachmentCount: supported.length,
        receiptUploadIds: uploadIds,
        errorMessage: null,
      });

      return { ok: true, status: 'queued', receipt_upload_ids: uploadIds };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.slice(0, 500)
          : 'Failed to process inbound email.';
      await this.recordLog({
        userEmail: channel.user_email,
        resendEmailId: emailId,
        fromAddress,
        toAddress: matchedRecipient.toAddress,
        subAddressTag: matchedRecipient.subAddressTag,
        subject,
        status: 'failed',
        attachmentCount: 0,
        receiptUploadIds: [],
        errorMessage: message,
      });
      return { ok: true, status: 'failed' };
    }
  }

  private async recordLog(entry: {
    userEmail: string;
    resendEmailId: string;
    fromAddress: string;
    toAddress: string;
    subAddressTag: string | null;
    subject: string | null;
    status: 'queued' | 'rejected_allowlist' | 'no_attachments' | 'failed';
    attachmentCount: number;
    receiptUploadIds: string[];
    errorMessage: string | null;
  }): Promise<void> {
    await this.database.query(
      `INSERT INTO inbound_email_logs
        (user_email, resend_email_id, from_address, to_address, sub_address_tag, subject,
         status, attachment_count, receipt_upload_ids, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid[], $10)
       ON CONFLICT (resend_email_id) DO NOTHING`,
      [
        entry.userEmail,
        entry.resendEmailId,
        entry.fromAddress,
        entry.toAddress,
        entry.subAddressTag,
        entry.subject,
        entry.status,
        entry.attachmentCount,
        entry.receiptUploadIds,
        entry.errorMessage,
      ],
    );
  }
}
