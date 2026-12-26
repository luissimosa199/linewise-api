import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { SupermarketUtils } from 'src/utilities/supermarket.util';
import { DataSource } from 'typeorm';
import { UpdateTicketDto } from '../tickets/dto/update-ticket.dto';
import { VendorMemoryService } from '../vendor-memory/vendor-memory.service';
import {
  DedupGuardService,
  type DuplicateReason,
  type DuplicateResolution,
  type ResolveDuplicateAction,
} from './dedup-guard.service';
import {
  fromMinorUnits,
  reconcileMath,
  TaxBreakdownLineSchema,
  toMinorUnits,
  type MathOverrideAudit,
  type TaxBreakdownLine,
} from './math-reconciler';
import type { Receipt } from './receipt-normalization';
import {
  createReceiptStorage,
  displayPreviewKey,
  pagePreviewKey,
} from './receipt-storage';

export type ReceiptStatus = {
  id: string;
  status: string;
  content_type?: string;
  parse_result: Receipt | null;
  parse_error: string | null;
  ticket_id: string | null;
  duplicate_of_upload_id?: string | null;
  duplicate_of_ticket_id?: string | null;
  duplicate_reason?: DuplicateReason | null;
  duplicate_distance?: number | null;
  duplicate_resolution?: DuplicateResolution | null;
};

export type SaveReceiptResult = {
  id: string;
  status: string;
  ticket_id: string;
  already_saved: boolean;
};

function formatReceiptStatus(job: ReceiptStatus): ReceiptStatus {
  const hasDuplicateFields =
    job.duplicate_reason !== undefined ||
    job.duplicate_resolution !== undefined ||
    job.duplicate_of_upload_id !== undefined ||
    job.duplicate_of_ticket_id !== undefined ||
    job.duplicate_distance !== undefined;

  return {
    id: job.id,
    status: job.status,
    ...(job.content_type ? { content_type: job.content_type } : {}),
    parse_result: job.parse_result ?? null,
    parse_error: job.parse_error ?? null,
    ticket_id: job.ticket_id ?? null,
    ...(hasDuplicateFields
      ? {
          duplicate_of_upload_id: job.duplicate_of_upload_id ?? null,
          duplicate_of_ticket_id: job.duplicate_of_ticket_id ?? null,
          duplicate_reason: job.duplicate_reason ?? null,
          duplicate_distance: job.duplicate_distance ?? null,
          duplicate_resolution: job.duplicate_resolution ?? null,
        }
      : {}),
  };
}

function detectUploadType(body: Buffer) {
  if (body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { extension: 'jpg', contentType: 'image/jpeg' };
  }
  if (body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { extension: 'png', contentType: 'image/png' };
  }
  if (
    body.toString('ascii', 0, 4) === 'RIFF' &&
    body.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { extension: 'webp', contentType: 'image/webp' };
  }
  if (body.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { extension: 'pdf', contentType: 'application/pdf' };
  }
  throw new BadRequestException('Use a JPEG, PNG, WebP, or PDF file.');
}

function toNumber(
  value: string | number | null | undefined,
  fallback = 0,
): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

@Injectable()
export class ReceiptUploadsService {
  constructor(
    @InjectDataSource() private readonly database: DataSource,
    @Optional() private readonly vendorMemory?: VendorMemoryService,
    @Optional() private readonly dedupGuard?: DedupGuardService,
  ) {}

  async upload(
    id: string,
    body: Buffer,
    userEmail: string,
    options?: { force?: boolean },
  ): Promise<ReceiptStatus | null> {
    const { extension, contentType } = detectUploadType(body);
    const checksum = createHash('sha256').update(body).digest('hex');
    const objectKey = 'receipts/' + id + '.' + extension;
    const bucket = process.env.RECEIPT_BUCKET || 'uploads';

    await this.database.query(
      `INSERT INTO receipt_uploads (id, bucket, object_key, content_type, checksum, user_email)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [id, bucket, objectKey, contentType, checksum, userEmail],
    );
    const [job] = await this.database.query<
      (ReceiptStatus & {
        checksum: string;
        bucket: string;
        object_key: string;
      })[]
    >(
      `SELECT id, status, content_type, parse_result, parse_error, ticket_id, checksum, bucket, object_key,
              duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
       FROM receipt_uploads WHERE id = $1 AND user_email = $2`,
      [id, userEmail],
    );
    if (!job || job.checksum !== checksum) {
      return null;
    }
    if (job.status !== 'uploading') {
      return formatReceiptStatus(job);
    }

    try {
      const client = createReceiptStorage();
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: job.bucket,
            Key: job.object_key,
            Body: body,
            ContentType: contentType,
          }),
        );
      } finally {
        client.destroy();
      }
    } catch {
      throw new ServiceUnavailableException(
        'Photo storage is temporarily unavailable. Retry the same upload.',
      );
    }

    if (this.dedupGuard) {
      const perceptualHash = await this.dedupGuard.computePerceptualHash(
        contentType,
        body,
      );
      const duplicateMatch = options?.force
        ? null
        : await this.dedupGuard.checkTier1({
            userEmail,
            excludeUploadId: id,
            sha256Hash: checksum,
            perceptualHash,
          });

      if (duplicateMatch) {
        await this.database.query(
          `UPDATE receipt_uploads
           SET status = 'awaiting_parser',
               sha256_hash = $2,
               perceptual_hash = $3,
               duplicate_of_upload_id = $4,
               duplicate_of_ticket_id = $5,
               duplicate_reason = $6,
               duplicate_distance = $7,
               duplicate_resolution = 'pending',
               updated_at = now()
           WHERE id = $1 AND status = 'uploading'`,
          [
            id,
            checksum,
            perceptualHash,
            duplicateMatch.duplicate_of_upload_id,
            duplicateMatch.duplicate_of_ticket_id,
            duplicateMatch.duplicate_reason,
            duplicateMatch.duplicate_distance,
          ],
        );
      } else {
        await this.database.query(
          `UPDATE receipt_uploads
           SET status = 'awaiting_parser',
               sha256_hash = $2,
               perceptual_hash = $3,
               updated_at = now()
           WHERE id = $1 AND status = 'uploading'`,
          [id, checksum, perceptualHash],
        );
      }
    } else {
      await this.database.query(
        `UPDATE receipt_uploads SET status = 'awaiting_parser', updated_at = now()
          WHERE id = $1 AND status = 'uploading'`,
        [id],
      );
    }
    return this.status(id, userEmail);
  }

  async status(id: string, userEmail: string): Promise<ReceiptStatus | null> {
    const [job] = await this.database.query<ReceiptStatus[]>(
      `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
              duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
       FROM receipt_uploads WHERE id = $1 AND user_email = $2`,
      [id, userEmail],
    );
    if (!job) return null;
    return formatReceiptStatus(job);
  }

  inbox(userEmail: string) {
    return this.database.query<ReceiptStatus[]>(
      `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
              duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
       FROM receipt_uploads WHERE user_email = $1 AND ticket_id IS NULL
       AND status <> 'uploading'
       AND COALESCE(duplicate_resolution, '') <> 'discarded'
       ORDER BY created_at DESC, id DESC`,
      [userEmail],
    );
  }

  private async deleteStoredObjectsBestEffort(target: {
    bucket: string;
    object_key: string;
    parse_result: Receipt | null;
  }): Promise<void> {
    try {
      const client = createReceiptStorage();
      try {
        const pageCount = Math.min(
          50,
          Math.max(1, Number(target.parse_result?.page_count ?? 1) || 1),
        );
        const keys = [target.object_key, displayPreviewKey(target.object_key)];
        for (let page = 1; page <= pageCount; page++) {
          keys.push(pagePreviewKey(target.object_key, page));
        }
        await Promise.all(
          keys.map((key) =>
            client
              .send(
                new DeleteObjectCommand({ Bucket: target.bucket, Key: key }),
                { abortSignal: AbortSignal.timeout(10000) },
              )
              .catch(() => undefined),
          ),
        );
      } finally {
        client.destroy();
      }
    } catch {
      // Storage cleanup failures must not roll back or fail DB state.
    }
  }

  async resolveDuplicate(
    id: string,
    userEmail: string,
    action: ResolveDuplicateAction,
  ): Promise<ReceiptStatus> {
    if (
      action !== 'keep_both' &&
      action !== 'discard' &&
      action !== 'replace'
    ) {
      throw new BadRequestException(
        'Action must be "keep_both", "discard", or "replace".',
      );
    }

    if (action === 'replace') {
      let storageCleanupTarget: {
        bucket: string;
        object_key: string;
        parse_result: Receipt | null;
      } | null = null;

      const updated = await this.database.transaction(async (manager) => {
        const [job] = await manager.query<ReceiptStatus[]>(
          `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
                  duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
           FROM receipt_uploads WHERE id = $1 AND user_email = $2 FOR UPDATE`,
          [id, userEmail],
        );
        if (!job) {
          throw new NotFoundException('Receipt upload not found.');
        }
        if (job.ticket_id) {
          throw new ConflictException(
            'Incoming receipt is already saved as a ticket.',
          );
        }
        if (!job.duplicate_of_upload_id && !job.duplicate_of_ticket_id) {
          throw new ConflictException(
            'Receipt upload has no duplicate target to replace.',
          );
        }

        let targetTicketId = job.duplicate_of_ticket_id ?? null;
        let matchedUpload: {
          id: string;
          bucket: string;
          object_key: string;
          parse_result: Receipt | null;
          ticket_id: string | null;
        } | null = null;

        if (job.duplicate_of_upload_id && job.duplicate_of_upload_id !== id) {
          const [row] = await manager.query<
            Array<{
              id: string;
              bucket: string;
              object_key: string;
              parse_result: Receipt | null;
              ticket_id: string | null;
            }>
          >(
            `SELECT id, bucket, object_key, parse_result, ticket_id
             FROM receipt_uploads
             WHERE id = $1 AND user_email = $2
             FOR UPDATE`,
            [job.duplicate_of_upload_id, userEmail],
          );
          if (row) {
            matchedUpload = row;
            if (!targetTicketId && row.ticket_id) {
              targetTicketId = row.ticket_id;
            }
          }
        }

        if (targetTicketId) {
          if (job.status !== 'saved' || !job.parse_result?.tickets?.[0]) {
            throw new ConflictException(
              'Incoming receipt must finish processing before replacing a saved ticket.',
            );
          }

          const [existingTicket] = await manager.query<
            Array<{
              id: string;
              supermarket: string;
              date: string;
              total_amount: string | number;
              currency: string;
              tax_id: string | null;
              category: string | null;
              receipt_upload_id: string | null;
              provenance: Record<string, unknown> | null;
              review_decisions: Record<string, unknown> | null;
            }>
          >(
            `SELECT id, supermarket, date, total_amount, currency, tax_id, category,
                    receipt_upload_id, provenance, review_decisions
             FROM tickets
             WHERE id = $1 AND user_email = $2
             FOR UPDATE`,
            [targetTicketId, userEmail],
          );
          if (!existingTicket) {
            throw new NotFoundException('Duplicate target ticket not found.');
          }

          const header = job.parse_result.tickets[0];
          const parsedItems = job.parse_result.items ?? [];
          const parsedAdjustments = job.parse_result.adjustments ?? [];
          const itemsToSave = parsedItems.map((item) => {
            const quantity = toNumber(item.quantity, 1);
            const total = toNumber(item.total, 0);
            const price =
              item.price !== null && item.price !== undefined
                ? toNumber(item.price, 0)
                : quantity > 0
                ? Number((total / quantity).toFixed(2))
                : total;
            return {
              name: (item.name ?? 'Producto').trim(),
              quantity,
              price,
              total,
            };
          });
          const discountsToSave = parsedAdjustments
            .filter((adj) => toNumber(adj.total, 0) < 0)
            .map((adj) => ({
              desc_name: (adj.name ?? 'Descuento').trim(),
              desc_amount: Math.abs(toNumber(adj.total, 0)),
            }));
          const inferredTaxes = Number(
            parsedAdjustments
              .filter((adj) => toNumber(adj.total, 0) > 0)
              .reduce((sum, adj) => sum + toNumber(adj.total, 0), 0)
              .toFixed(2),
          );
          const discountSum = discountsToSave.reduce(
            (sum, d) => sum + d.desc_amount,
            0,
          );
          const computedSum = fromMinorUnits(
            itemsToSave.reduce(
              (sum, item) => sum + (toMinorUnits(item.total) ?? 0),
              0,
            ) +
              (toMinorUnits(inferredTaxes) ?? 0) -
              (toMinorUnits(discountSum) ?? 0),
          );
          const totalAmount = toNumber(header.total_amount, computedSum);
          const purchaseDate =
            (header.date ?? '').trim() || new Date().toISOString();
          const currency =
            ((header as { currency?: string }).currency ?? 'ARS')
              .trim()
              .toUpperCase()
              .slice(0, 8) || 'ARS';
          const taxId = ((header as { tax_id?: string }).tax_id ?? '').trim();
          const category =
            (header.category ?? '').trim() ||
            (existingTicket.category ?? '').trim();
          const rawSupermarket = (header.supermarket ?? '').trim();
          const matchedSupermarket = rawSupermarket
            ? SupermarketUtils.getSupermarketFromName(rawSupermarket)
            : undefined;
          const supermarket = matchedSupermarket ?? (rawSupermarket || 'OTRO');
          const logoLink = matchedSupermarket
            ? SupermarketUtils.getLogo(matchedSupermarket) ?? ''
            : '';

          const mathReconciliation = reconcileMath({
            line_items: itemsToSave.map((item, idx) => ({
              name: item.name,
              quantity: item.quantity,
              unit_price: item.price,
              total: item.total,
              confidence:
                job.parse_result?.canonical?.line_items?.[idx]?.confidence ??
                null,
            })),
            taxes: inferredTaxes,
            perceptions: 0,
            discounts: discountsToSave,
            total: totalAmount,
            currency,
            override: null,
          });
          const hasValidationErrors =
            Array.isArray(job.parse_result.validation_errors) &&
            job.parse_result.validation_errors.length > 0;
          const reviewStatus =
            mathReconciliation.status === 'verified' && !hasValidationErrors
              ? 'verified'
              : 'needs_review';

          const nowIso = new Date().toISOString();
          const priorProvenance =
            existingTicket.provenance &&
            typeof existingTicket.provenance === 'object'
              ? existingTicket.provenance
              : {};
          const priorHistory = Array.isArray(
            (priorProvenance as { replaced_history?: unknown })
              .replaced_history,
          )
            ? (priorProvenance as { replaced_history: unknown[] })
                .replaced_history
            : [];
          const nextProvenance = {
            ...priorProvenance,
            source: 'receipt_upload',
            upload_id: job.id,
            duplicate_reason: job.duplicate_reason ?? null,
            duplicate_resolution: 'replaced',
            math_reconciliation: mathReconciliation,
            replaced_history: [
              ...priorHistory,
              {
                replaced_at: nowIso,
                replaced_by_upload_id: job.id,
                previous_upload_id: existingTicket.receipt_upload_id,
                previous_supermarket: existingTicket.supermarket,
                previous_date: existingTicket.date,
                previous_total_amount: existingTicket.total_amount,
                previous_currency: existingTicket.currency,
                previous_tax_id: existingTicket.tax_id,
                previous_category: existingTicket.category,
              },
            ],
          };
          const priorDecisions =
            existingTicket.review_decisions &&
            typeof existingTicket.review_decisions === 'object'
              ? existingTicket.review_decisions
              : {};
          const nextDecisions = {
            ...priorDecisions,
            replaced_at: nowIso,
            replaced_by: userEmail,
          };

          await manager.query(
            `UPDATE tickets
             SET logo_link = $2,
                 total_amount = $3,
                 address = $4,
                 date = $5,
                 payment_method = $6,
                 og_ticket_url = $7,
                 supermarket = $8,
                 currency = $9,
                 tax_id = $10,
                 category = $11,
                 taxes = $12,
                 perceptions = 0,
                 review_status = $13,
                 review_decisions = $14::jsonb,
                 provenance = $15::jsonb,
                 receipt_upload_id = $16,
                 revision = COALESCE(revision, 1) + 1,
                 updated_at = now()
             WHERE id = $1 AND user_email = $17`,
            [
              existingTicket.id,
              logoLink,
              totalAmount,
              (header.address ?? '').trim(),
              purchaseDate,
              (header.payment_method ?? '').trim(),
              `receipt-upload:${job.id}`,
              supermarket,
              currency,
              taxId,
              category,
              inferredTaxes,
              reviewStatus,
              JSON.stringify(nextDecisions),
              JSON.stringify(nextProvenance),
              job.id,
              userEmail,
            ],
          );

          await manager.query(`DELETE FROM ticket_items WHERE ticket_id = $1`, [
            existingTicket.id,
          ]);
          for (const item of itemsToSave) {
            await manager.query(
              `INSERT INTO ticket_items (name, quantity, price, total, ticket_id)
               VALUES ($1, $2, $3, $4, $5)`,
              [
                item.name,
                item.quantity,
                item.price,
                item.total,
                existingTicket.id,
              ],
            );
          }

          await manager.query(`DELETE FROM discounts WHERE ticket_id = $1`, [
            existingTicket.id,
          ]);
          for (const discount of discountsToSave) {
            await manager.query(
              `INSERT INTO discounts (desc_name, desc_amount, ticket_id)
               VALUES ($1, $2, $3)`,
              [
                discount.desc_name || 'Descuento',
                discount.desc_amount,
                existingTicket.id,
              ],
            );
          }

          const previousUploadId = existingTicket.receipt_upload_id;
          if (previousUploadId && previousUploadId !== job.id) {
            await manager.query(
              `UPDATE receipt_uploads
               SET ticket_id = NULL,
                   duplicate_resolution = 'discarded',
                   updated_at = now()
               WHERE id = $1 AND user_email = $2`,
              [previousUploadId, userEmail],
            );
          }

          await manager.query(
            `UPDATE receipt_uploads
             SET ticket_id = $2,
                 duplicate_resolution = 'replaced',
                 updated_at = now()
             WHERE id = $1 AND user_email = $3`,
            [job.id, existingTicket.id, userEmail],
          );

          const [replacedRow] = await manager.query<ReceiptStatus[]>(
            `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
                    duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
             FROM receipt_uploads WHERE id = $1 AND user_email = $2`,
            [id, userEmail],
          );
          return formatReceiptStatus(replacedRow);
        }

        if (!matchedUpload) {
          throw new NotFoundException('Duplicate target upload not found.');
        }

        await manager.query(
          `UPDATE receipt_uploads
           SET duplicate_resolution = 'discarded',
               updated_at = now()
           WHERE id = $1 AND user_email = $2`,
          [matchedUpload.id, userEmail],
        );
        storageCleanupTarget = matchedUpload;

        if (job.status === 'awaiting_parser') {
          await manager.query(
            `UPDATE receipt_uploads
             SET duplicate_resolution = 'replaced',
                 parse_available_at = now(),
                 updated_at = now()
             WHERE id = $1 AND user_email = $2`,
            [id, userEmail],
          );
        } else {
          await manager.query(
            `UPDATE receipt_uploads
             SET duplicate_resolution = 'replaced',
                 updated_at = now()
             WHERE id = $1 AND user_email = $2`,
            [id, userEmail],
          );
        }

        const [replacedRow] = await manager.query<ReceiptStatus[]>(
          `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
                  duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
           FROM receipt_uploads WHERE id = $1 AND user_email = $2`,
          [id, userEmail],
        );
        return formatReceiptStatus(replacedRow);
      });

      if (storageCleanupTarget) {
        await this.deleteStoredObjectsBestEffort(storageCleanupTarget);
      }
      return updated;
    }

    const [job] = await this.database.query<ReceiptStatus[]>(
      `SELECT id, status, content_type, parse_result, parse_error, ticket_id,
              duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
       FROM receipt_uploads WHERE id = $1 AND user_email = $2`,
      [id, userEmail],
    );
    if (!job) {
      throw new NotFoundException('Receipt upload not found.');
    }

    if (action === 'keep_both') {
      if (job.status === 'awaiting_parser') {
        await this.database.query(
          `UPDATE receipt_uploads
           SET duplicate_resolution = 'kept_both',
               parse_available_at = now(),
               updated_at = now()
           WHERE id = $1 AND user_email = $2`,
          [id, userEmail],
        );
      } else {
        await this.database.query(
          `UPDATE receipt_uploads
           SET duplicate_resolution = 'kept_both',
               updated_at = now()
           WHERE id = $1 AND user_email = $2`,
          [id, userEmail],
        );
      }
    } else {
      await this.database.query(
        `UPDATE receipt_uploads
         SET duplicate_resolution = 'discarded',
             updated_at = now()
         WHERE id = $1 AND user_email = $2`,
        [id, userEmail],
      );
    }

    const updated = await this.status(id, userEmail);
    if (!updated) {
      throw new NotFoundException('Receipt upload not found.');
    }
    return updated;
  }

  async original(id: string, userEmail: string) {
    const result = await this.readObject(id, userEmail, (key) => [
      { key, type: null },
    ]);
    return result
      ? {
          bytes: result.bytes,
          type: detectUploadType(result.bytes).contentType,
        }
      : null;
  }

  preview(id: string, userEmail: string, page = 1) {
    const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
    return this.readObject(id, userEmail, (key) =>
      safePage === 1
        ? [
            { key: displayPreviewKey(key), type: 'image/webp' as const },
            { key: pagePreviewKey(key, 1), type: 'image/jpeg' as const },
          ]
        : [{ key: pagePreviewKey(key, safePage), type: 'image/jpeg' as const }],
    );
  }

  private async readObject<T extends string | null>(
    id: string,
    userEmail: string,
    candidatesForKey: (objectKey: string) => Array<{ key: string; type: T }>,
  ): Promise<{ bytes: Buffer; type: T } | null> {
    const [job] = await this.database.query<
      { bucket: string; object_key: string }[]
    >(
      `SELECT bucket, object_key FROM receipt_uploads
       WHERE id = $1 AND user_email = $2 AND status = 'saved'`,
      [id, userEmail],
    );
    if (!job) return null;
    const client = createReceiptStorage();
    try {
      for (const candidate of candidatesForKey(job.object_key)) {
        try {
          const { Body } = await client.send(
            new GetObjectCommand({
              Bucket: job.bucket,
              Key: candidate.key,
            }),
            { abortSignal: AbortSignal.timeout(15000) },
          );
          if (Body) {
            return {
              bytes: Buffer.from(await Body.transformToByteArray()),
              type: candidate.type,
            };
          }
        } catch (error) {
          if (
            error?.name === 'NoSuchKey' ||
            error?.$metadata?.httpStatusCode === 404
          ) {
            continue;
          }
          throw new ServiceUnavailableException('Receipt preview unavailable.');
        }
      }
      return null;
    } finally {
      client.destroy();
    }
  }

  async remove(
    id: string,
    userEmail: string,
  ): Promise<{ deleted: true; id: string }> {
    const [removed] = await this.database.query<
      Array<{
        id: string;
        bucket: string;
        object_key: string;
        parse_result: Receipt | null;
      }>
    >(
      `DELETE FROM receipt_uploads
       WHERE id = $1 AND user_email = $2
       RETURNING id, bucket, object_key, parse_result`,
      [id, userEmail],
    );
    if (!removed) {
      throw new NotFoundException('Receipt upload not found.');
    }

    // Best-effort cleanup of stored original and processed page previews.
    try {
      const client = createReceiptStorage();
      try {
        const pageCount = Math.min(
          50,
          Math.max(1, Number(removed.parse_result?.page_count ?? 1) || 1),
        );
        const keys = [
          removed.object_key,
          displayPreviewKey(removed.object_key),
        ];
        for (let page = 1; page <= pageCount; page++) {
          keys.push(pagePreviewKey(removed.object_key, page));
        }
        await Promise.all(
          keys.map((key) =>
            client
              .send(
                new DeleteObjectCommand({ Bucket: removed.bucket, Key: key }),
                { abortSignal: AbortSignal.timeout(10000) },
              )
              .catch(() => undefined),
          ),
        );
      } finally {
        client.destroy();
      }
    } catch {
      // Storage cleanup failures must not roll back or fail an already-deleted row.
    }

    return { deleted: true, id: removed.id };
  }

  async saveToTickets(
    id: string,
    userEmail: string,
    overrides?: UpdateTicketDto,
    idempotencyKey?: string,
  ): Promise<SaveReceiptResult> {
    return this.database.transaction(async (manager) => {
      const [job] = await manager.query<ReceiptStatus[]>(
        `SELECT id, status, parse_result, parse_error, ticket_id,
                duplicate_of_upload_id, duplicate_of_ticket_id, duplicate_reason, duplicate_distance, duplicate_resolution
         FROM receipt_uploads WHERE id = $1 AND user_email = $2 FOR UPDATE`,
        [id, userEmail],
      );
      if (!job) {
        throw new NotFoundException('Receipt upload not found.');
      }
      if (job.ticket_id) {
        return {
          id: job.id,
          status: job.status,
          ticket_id: job.ticket_id,
          already_saved: true,
        };
      }
      if (job.duplicate_resolution === 'discarded') {
        throw new ConflictException(
          'Discarded duplicate receipt cannot be saved.',
        );
      }
      if (job.status !== 'saved' || !job.parse_result?.tickets?.[0]) {
        throw new ConflictException(
          'Receipt upload is not parsed and ready to save.',
        );
      }

      const header = job.parse_result.tickets[0];
      const parsedItems = job.parse_result.items ?? [];
      const parsedAdjustments = job.parse_result.adjustments ?? [];
      const itemsToSave = Array.isArray(overrides?.ticket_items)
        ? overrides.ticket_items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            price: item.price,
            total: item.total,
          }))
        : parsedItems.map((item) => {
            const quantity = toNumber(item.quantity, 1);
            const total = toNumber(item.total, 0);
            const price =
              item.price !== null && item.price !== undefined
                ? toNumber(item.price, 0)
                : quantity > 0
                ? Number((total / quantity).toFixed(2))
                : total;
            return {
              name: (item.name ?? 'Producto').trim(),
              quantity,
              price,
              total,
            };
          });

      const discountsToSave = Array.isArray(overrides?.discounts)
        ? overrides.discounts.map((d) => ({
            desc_name: (d.desc_name ?? 'Descuento').trim(),
            desc_amount: Math.abs(toNumber(d.desc_amount, 0)),
          }))
        : parsedAdjustments
            .filter((adj) => toNumber(adj.total, 0) < 0)
            .map((adj) => ({
              desc_name: (adj.name ?? 'Descuento').trim(),
              desc_amount: Math.abs(toNumber(adj.total, 0)),
            }));

      const validTaxLines: TaxBreakdownLine[] = Array.isArray(
        overrides?.tax_lines,
      )
        ? overrides.tax_lines
            .map((line) => TaxBreakdownLineSchema.safeParse(line))
            .filter(
              (result): result is { success: true; data: TaxBreakdownLine } =>
                result.success,
            )
            .map((result) => result.data)
        : [];

      const taxLinesTaxes = fromMinorUnits(
        validTaxLines
          .filter((line) => line.category === 'tax')
          .reduce((sum, line) => sum + (toMinorUnits(line.amount) ?? 0), 0),
      );
      const taxLinesPerceptions = fromMinorUnits(
        validTaxLines
          .filter((line) => line.category === 'perception')
          .reduce((sum, line) => sum + (toMinorUnits(line.amount) ?? 0), 0),
      );

      const inferredTaxes = parsedAdjustments
        .filter((adj) => toNumber(adj.total, 0) > 0)
        .reduce((sum, adj) => sum + toNumber(adj.total, 0), 0);

      const taxes =
        overrides?.taxes !== undefined
          ? toNumber(overrides.taxes, 0)
          : validTaxLines.length > 0
          ? taxLinesTaxes
          : Number(inferredTaxes.toFixed(2));
      const perceptions =
        overrides?.perceptions !== undefined
          ? toNumber(overrides.perceptions, 0)
          : validTaxLines.length > 0
          ? taxLinesPerceptions
          : 0;
      const discountSum = discountsToSave.reduce(
        (sum, d) => sum + d.desc_amount,
        0,
      );
      const computedSum = fromMinorUnits(
        itemsToSave.reduce(
          (sum, item) => sum + (toMinorUnits(item.total) ?? 0),
          0,
        ) +
          (toMinorUnits(taxes) ?? 0) +
          (toMinorUnits(perceptions) ?? 0) -
          (toMinorUnits(discountSum) ?? 0),
      );

      const totalAmount =
        overrides?.total_amount !== undefined
          ? toNumber(overrides.total_amount, computedSum)
          : toNumber(header.total_amount, computedSum);
      const purchaseDate =
        (overrides?.date ?? header.date ?? '').trim() ||
        new Date().toISOString();
      const currency =
        (
          overrides?.currency ??
          (header as { currency?: string }).currency ??
          'ARS'
        )
          .trim()
          .toUpperCase()
          .slice(0, 8) || 'ARS';
      const taxId = (
        overrides?.tax_id ??
        (header as { tax_id?: string }).tax_id ??
        ''
      ).trim();

      const nowIso = new Date().toISOString();
      const rawOverride = overrides?.math_override;
      const overrideAuditInput: Partial<MathOverrideAudit> | null =
        rawOverride && rawOverride.reason?.trim()
          ? {
              reason: rawOverride.reason.trim(),
              note: rawOverride.note?.trim() || null,
              ...(rawOverride.delta_accepted !== undefined
                ? { delta_accepted: rawOverride.delta_accepted }
                : {}),
              overridden_by: userEmail,
              overridden_at: nowIso,
            }
          : null;

      const mathReconciliation = reconcileMath({
        line_items: itemsToSave.map((item, idx) => ({
          name: item.name,
          quantity: item.quantity,
          unit_price: item.price,
          total: item.total,
          confidence:
            job.parse_result?.canonical?.line_items?.[idx]?.confidence ?? null,
        })),
        taxes,
        perceptions,
        discounts: discountsToSave,
        total: totalAmount,
        currency,
        override: overrideAuditInput,
      });

      const hasMathMismatch = mathReconciliation.status === 'mismatch';
      const hasMathOverride =
        mathReconciliation.status === 'overridden' &&
        Boolean(mathReconciliation.override);

      let rawSupermarket = (
        overrides?.supermarket ??
        header.supermarket ??
        ''
      ).trim();
      let category = (overrides?.category ?? '').trim();
      const hasValidationErrors =
        Array.isArray(job.parse_result.validation_errors) &&
        job.parse_result.validation_errors.length > 0;
      let reviewStatus: 'verified' | 'needs_review' =
        overrides?.review_status ?? 'needs_review';
      if (hasMathMismatch) {
        reviewStatus = 'needs_review';
      }
      let vendorProvenance: Record<string, unknown> = {};

      if (this.vendorMemory) {
        const mathVerified =
          itemsToSave.length > 0 && mathReconciliation.status === 'verified';
        const applied = await this.vendorMemory.applyRuleToDocument(
          userEmail,
          {
            supermarket: rawSupermarket,
            taxId,
            category,
            reviewStatus,
            mathVerified,
            explicitFields: {
              supermarket: Boolean(overrides?.supermarket?.trim()),
              category: Boolean(overrides?.category?.trim()),
              reviewStatus: Boolean(overrides?.review_status),
            },
          },
          manager,
        );
        if (applied.matched) {
          if (applied.supermarket) rawSupermarket = applied.supermarket;
          if (applied.category) category = applied.category;
          if (
            applied.reviewStatus &&
            !hasValidationErrors &&
            !hasMathMismatch
          ) {
            reviewStatus = applied.reviewStatus as 'verified' | 'needs_review';
          }
          vendorProvenance = applied.provenancePatch;
        }
      }

      const suggestedCategory = (header.category ?? '').trim();
      let usedSuggestedCategory = false;
      if (!category && suggestedCategory) {
        category = suggestedCategory;
        usedSuggestedCategory = true;
      }

      const matchedSupermarket = rawSupermarket
        ? SupermarketUtils.getSupermarketFromName(rawSupermarket)
        : undefined;
      const supermarket = matchedSupermarket ?? (rawSupermarket || 'OTRO');
      const logoLink = matchedSupermarket
        ? SupermarketUtils.getLogo(matchedSupermarket) ?? ''
        : '';

      let duplicateReason = job.duplicate_reason ?? null;
      let duplicateOfTicketId = job.duplicate_of_ticket_id ?? null;
      let duplicateOfUploadId = job.duplicate_of_upload_id ?? null;
      let duplicateResolution = job.duplicate_resolution ?? null;

      if (this.dedupGuard && duplicateResolution !== 'kept_both') {
        if (!duplicateReason) {
          const tier2Match = await this.dedupGuard.checkTier2(
            {
              userEmail,
              excludeUploadId: job.id,
              vendorName: supermarket,
              purchaseDate,
              totalAmount,
              currency,
            },
            manager,
          );
          if (tier2Match) {
            duplicateReason = tier2Match.duplicate_reason;
            duplicateOfTicketId = tier2Match.duplicate_of_ticket_id;
            duplicateOfUploadId = tier2Match.duplicate_of_upload_id;
            duplicateResolution = 'pending';
            await manager.query(
              `UPDATE receipt_uploads
               SET duplicate_reason = $2,
                   duplicate_of_ticket_id = $3,
                   duplicate_of_upload_id = COALESCE(duplicate_of_upload_id, $4),
                   duplicate_resolution = 'pending',
                   updated_at = now()
               WHERE id = $1`,
              [
                job.id,
                duplicateReason,
                duplicateOfTicketId,
                duplicateOfUploadId,
              ],
            );
          }
        }
        if (duplicateResolution === 'pending') {
          reviewStatus = 'needs_review';
        }
      }

      const reviewDecisions = {
        ...(overrides?.review_decisions ?? {}),
        ...(hasValidationErrors
          ? { validation_errors: job.parse_result.validation_errors }
          : {}),
        ...(hasMathOverride && mathReconciliation.override
          ? {
              math_override: mathReconciliation.override,
              audit_events: [
                {
                  type: 'math_override',
                  user_id: userEmail,
                  delta_accepted: mathReconciliation.override.delta_accepted,
                  reason: mathReconciliation.override.reason,
                  note: mathReconciliation.override.note ?? null,
                  timestamp: mathReconciliation.override.overridden_at,
                },
              ],
            }
          : {}),
        saved_at: nowIso,
        saved_by: userEmail,
      };
      const provenance = {
        source: 'receipt_upload',
        upload_id: job.id,
        ...(job.parse_result.page_count
          ? { page_count: job.parse_result.page_count }
          : {}),
        ...(job.parse_result.source_content_type
          ? { source_content_type: job.parse_result.source_content_type }
          : {}),
        ...(job.parse_result.chunk_summary
          ? { chunk_summary: job.parse_result.chunk_summary }
          : {}),
        math_reconciliation: mathReconciliation,
        ...(validTaxLines.length > 0 ? { tax_lines: validTaxLines } : {}),
        ...(job.parse_result.schema_id
          ? {
              schema_id: job.parse_result.schema_id,
              schema_version: job.parse_result.schema_version,
            }
          : {}),
        ...(job.parse_result.custom_fields
          ? { custom_fields: job.parse_result.custom_fields }
          : {}),
        ...(usedSuggestedCategory ? { category_source: 'llm_suggested' } : {}),
        ...(duplicateReason
          ? {
              duplicate_reason: duplicateReason,
              duplicate_of_ticket_id: duplicateOfTicketId,
              duplicate_resolution: duplicateResolution,
            }
          : {}),
        ...vendorProvenance,
        ...(overrides?.provenance ?? {}),
      };
      const normalizedKey = idempotencyKey?.trim() || null;

      const ticketId = randomUUID();
      const now = new Date();

      await manager.query(
        `INSERT INTO tickets
          (id, logo_link, total_amount, address, date, payment_method, og_ticket_url, supermarket,
           currency, tax_id, category, taxes, perceptions, review_status, review_decisions, provenance,
           receipt_upload_id, revision, last_idempotency_key, user_email, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                 $9, $10, $11, $12, $13, $14, $15::jsonb, $16::jsonb,
                 $17, 1, $18, $19, $20, $21)`,
        [
          ticketId,
          logoLink,
          totalAmount,
          (overrides?.address ?? header.address ?? '').trim(),
          purchaseDate,
          (overrides?.payment_method ?? header.payment_method ?? '').trim(),
          `receipt-upload:${job.id}`,
          supermarket,
          currency,
          taxId,
          category,
          taxes,
          perceptions,
          reviewStatus,
          JSON.stringify(reviewDecisions),
          JSON.stringify(provenance),
          job.id,
          normalizedKey,
          userEmail,
          now,
          now,
        ],
      );

      for (const item of itemsToSave) {
        await manager.query(
          `INSERT INTO ticket_items (name, quantity, price, total, ticket_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            (item.name || 'Producto').trim(),
            toNumber(item.quantity, 1),
            toNumber(item.price, 0),
            toNumber(item.total, 0),
            ticketId,
          ],
        );
      }

      for (const discount of discountsToSave) {
        await manager.query(
          `INSERT INTO discounts (desc_name, desc_amount, ticket_id)
           VALUES ($1, $2, $3)`,
          [
            discount.desc_name || 'Descuento',
            Math.abs(toNumber(discount.desc_amount, 0)),
            ticketId,
          ],
        );
      }

      await manager.query(
        `UPDATE receipt_uploads SET ticket_id = $2, updated_at = now() WHERE id = $1`,
        [job.id, ticketId],
      );

      if (overrides?.learn_vendor_rule && this.vendorMemory) {
        if (taxId || supermarket) {
          await this.vendorMemory.createOrUpsert(
            userEmail,
            {
              match_tax_id: taxId || null,
              canonical_vendor_name: supermarket || null,
              default_category: category || null,
            },
            manager,
          );
        }
      }

      return {
        id: job.id,
        status: job.status,
        ticket_id: ticketId,
        already_saved: false,
      };
    });
  }
}
