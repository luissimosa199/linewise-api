import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { SupermarketUtils } from 'src/utilities/supermarket.util';
import type { DataSource, EntityManager } from 'typeorm';
import { renderPdfFirstPageForHash } from './document-image';

export type DuplicateReason =
  | 'exact_hash'
  | 'perceptual_hash'
  | 'composite_key';

export type DuplicateResolution =
  | 'pending'
  | 'kept_both'
  | 'discarded'
  | 'merged'
  | 'replaced';

export type ResolveDuplicateAction = 'keep_both' | 'discard' | 'replace';

export type DuplicateMatch = {
  duplicate_of_upload_id: string | null;
  duplicate_of_ticket_id: string | null;
  duplicate_reason: DuplicateReason;
  duplicate_distance: number | null;
};

type Queryable = Pick<DataSource | EntityManager, 'query'>;

const maxImagePixels = 32_000_000;
const defaultMaxHammingDistance = 6;
const defaultTier1CandidateLimit = 500;

export function getDefaultMaxHammingDistance(): number {
  const raw = process.env.DEDUP_PHASH_MAX_DISTANCE;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 64) {
      return parsed;
    }
  }
  return defaultMaxHammingDistance;
}

export function computeSha256(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Computes a 64-bit difference hash (dHash) over a 9x8 grayscale downsampled
 * representation of an image. For PDFs, rasterizes page 1 first and falls back
 * gracefully to `null` (sha256-only dedup) if rasterization fails.
 */
export async function computePerceptualHash(
  contentType: string,
  body: Buffer,
): Promise<string | null> {
  try {
    let imageBytes = body;
    if (contentType === 'application/pdf') {
      const rendered = await renderPdfFirstPageForHash(body);
      if (!rendered) return null;
      imageBytes = rendered;
    }

    const { data, info } = await sharp(imageBytes, {
      limitInputPixels: maxImagePixels,
    })
      .autoOrient()
      .greyscale()
      .resize(9, 8, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.width !== 9 || info.height !== 8 || data.length < 72) {
      return null;
    }

    const bytes = Buffer.alloc(8);
    let bitIndex = 0;
    for (let y = 0; y < 8; y++) {
      const rowOffset = y * 9;
      for (let x = 0; x < 8; x++) {
        const left = data[rowOffset + x];
        const right = data[rowOffset + x + 1];
        if (left > right) {
          bytes[bitIndex >> 3] |= 1 << (7 - (bitIndex & 7));
        }
        bitIndex++;
      }
    }
    return bytes.toString('hex');
  } catch {
    return null;
  }
}

const nibblePopcount = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

export function hammingDistanceHex(hashA: string, hashB: string): number {
  const a = hashA.trim().toLowerCase();
  const b = hashB.trim().toLowerCase();
  if (!a || a.length !== b.length) {
    return Number.POSITIVE_INFINITY;
  }
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    const na = parseInt(a[i], 16);
    const nb = parseInt(b[i], 16);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      return Number.POSITIVE_INFINITY;
    }
    distance += nibblePopcount[na ^ nb];
  }
  return distance;
}

export function normalizeVendorName(value: string | null | undefined): string {
  const raw = (value ?? '').trim();
  if (!raw) return '';
  const canonical = SupermarketUtils.getSupermarketFromName(raw);
  const target = canonical ?? raw;
  return target
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizePurchaseDateDay(
  value: string | null | undefined,
): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const dmyMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    const year = dmyMatch[3];
    return `${year}-${month}-${day}`;
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return null;
}

export function normalizeCurrency(value: string | null | undefined): string {
  const cleaned = (value ?? '').trim().toUpperCase().slice(0, 8);
  return cleaned || 'ARS';
}

export function normalizeAmountCents(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100);
}

export async function findTier1Duplicate(
  database: Queryable,
  params: {
    userEmail: string;
    excludeUploadId: string;
    sha256Hash: string;
    perceptualHash: string | null;
    maxHammingDistance?: number;
  },
): Promise<DuplicateMatch | null> {
  const [exactMatch] = await database.query<
    Array<{ id: string; ticket_id: string | null }>
  >(
    `SELECT id, ticket_id
     FROM receipt_uploads
     WHERE user_email = $1
       AND id <> $2
       AND (sha256_hash = $3 OR checksum = $3)
       AND status NOT IN ('uploading', 'failed')
       AND COALESCE(duplicate_resolution, '') <> 'discarded'
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    [params.userEmail, params.excludeUploadId, params.sha256Hash],
  );

  if (exactMatch) {
    return {
      duplicate_of_upload_id: exactMatch.id,
      duplicate_of_ticket_id: exactMatch.ticket_id ?? null,
      duplicate_reason: 'exact_hash',
      duplicate_distance: 0,
    };
  }

  if (!params.perceptualHash) {
    return null;
  }

  const threshold = params.maxHammingDistance ?? getDefaultMaxHammingDistance();
  const candidates = await database.query<
    Array<{ id: string; ticket_id: string | null; perceptual_hash: string }>
  >(
    `SELECT id, ticket_id, perceptual_hash
     FROM receipt_uploads
     WHERE user_email = $1
       AND id <> $2
       AND perceptual_hash IS NOT NULL
       AND status NOT IN ('uploading', 'failed')
       AND COALESCE(duplicate_resolution, '') <> 'discarded'
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [params.userEmail, params.excludeUploadId, defaultTier1CandidateLimit],
  );

  let best: { id: string; ticket_id: string | null; distance: number } | null =
    null;
  for (const candidate of candidates) {
    const distance = hammingDistanceHex(
      params.perceptualHash,
      candidate.perceptual_hash,
    );
    if (distance <= threshold && (!best || distance < best.distance)) {
      best = {
        id: candidate.id,
        ticket_id: candidate.ticket_id ?? null,
        distance,
      };
      if (distance === 0) break;
    }
  }

  if (!best) return null;
  return {
    duplicate_of_upload_id: best.id,
    duplicate_of_ticket_id: best.ticket_id,
    duplicate_reason: 'perceptual_hash',
    duplicate_distance: best.distance,
  };
}

export async function findTier2Duplicate(
  database: Queryable,
  params: {
    userEmail: string;
    excludeUploadId: string;
    excludeTicketId?: string | null;
    vendorName: string | null | undefined;
    purchaseDate: string | null | undefined;
    totalAmount: string | number | null | undefined;
    currency: string | null | undefined;
  },
): Promise<DuplicateMatch | null> {
  const normalizedVendor = normalizeVendorName(params.vendorName);
  const purchaseDateDay = normalizePurchaseDateDay(params.purchaseDate);
  const amountCents = normalizeAmountCents(params.totalAmount);
  const currency = normalizeCurrency(params.currency);

  if (!normalizedVendor || !purchaseDateDay || amountCents === null) {
    return null;
  }

  const candidates = await database.query<
    Array<{
      id: string;
      supermarket: string;
      date: string;
      total_amount: string | number;
      currency: string;
      receipt_upload_id: string | null;
    }>
  >(
    `SELECT t.id, t.supermarket, t.date, t.total_amount, t.currency, t.receipt_upload_id
     FROM tickets t
     LEFT JOIN receipt_uploads ru ON ru.id = t.receipt_upload_id
     WHERE t.user_email = $1
       AND COALESCE(UPPER(t.currency), 'ARS') = $2
       AND ROUND(t.total_amount * 100) = $3
       AND (t.receipt_upload_id IS NULL OR t.receipt_upload_id <> $4)
       AND ($5::uuid IS NULL OR t.id <> $5::uuid)
       AND COALESCE(ru.duplicate_resolution, '') <> 'discarded'
     ORDER BY t.created_at ASC, t.id ASC
     LIMIT 50`,
    [
      params.userEmail,
      currency,
      amountCents,
      params.excludeUploadId,
      params.excludeTicketId ?? null,
    ],
  );

  for (const row of candidates) {
    if (
      normalizeVendorName(row.supermarket) === normalizedVendor &&
      normalizePurchaseDateDay(row.date) === purchaseDateDay
    ) {
      return {
        duplicate_of_upload_id: row.receipt_upload_id ?? null,
        duplicate_of_ticket_id: row.id,
        duplicate_reason: 'composite_key',
        duplicate_distance: null,
      };
    }
  }

  return null;
}

@Injectable()
export class DedupGuardService {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  computeSha256(body: Buffer): string {
    return computeSha256(body);
  }

  computePerceptualHash(
    contentType: string,
    body: Buffer,
  ): Promise<string | null> {
    return computePerceptualHash(contentType, body);
  }

  checkTier1(
    params: {
      userEmail: string;
      excludeUploadId: string;
      sha256Hash: string;
      perceptualHash: string | null;
      maxHammingDistance?: number;
    },
    db: Queryable = this.database,
  ): Promise<DuplicateMatch | null> {
    return findTier1Duplicate(db, params);
  }

  checkTier2(
    params: {
      userEmail: string;
      excludeUploadId: string;
      excludeTicketId?: string | null;
      vendorName: string | null | undefined;
      purchaseDate: string | null | undefined;
      totalAmount: string | number | null | undefined;
      currency: string | null | undefined;
    },
    db: Queryable = this.database,
  ): Promise<DuplicateMatch | null> {
    return findTier2Duplicate(db, params);
  }
}
