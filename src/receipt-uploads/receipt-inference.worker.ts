import { GetObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { resolveCustomSchemaFromDb } from '../schemas/schemas.service';
import { findTier2Duplicate } from './dedup-guard.service';
import { extractPdfDocument, prepareReceiptJpeg } from './document-image';
import {
  createInferenceProviderFromEnv,
  InferenceAuthorizationError,
  InferenceBusyError,
  InferenceTerminalError,
  type InferenceRuntimeConfig,
} from './inference-provider';
import { prepareReceiptDisplayWebp } from './receipt-display';
import { extractPdfReceipt, extractReceipt } from './receipt-extractor';
import type { Receipt } from './receipt-normalization';
import {
  createReceiptStorage,
  storeDisplayPreview,
  storePagePreviews,
  storePreview,
} from './receipt-storage';

const maxAttempts = 8;
const maxUpload = 15 * 1024 * 1024;
const maxPdfPages = 20;

type Job = {
  id: string;
  bucket: string;
  object_key: string;
  content_type: string;
  parse_attempts: number;
  user_email?: string | null;
  duplicate_resolution?: string | null;
};

async function claim(database: DataSource, token: string) {
  await database.query(
    `UPDATE receipt_uploads
     SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
       parse_error = 'Parser interrupted on the final attempt.', updated_at = now()
     WHERE status = 'processing' AND lease_expires_at <= now()
       AND parse_attempts >= $1`,
    [maxAttempts],
  );

  const [job] = await database.query<Job[]>(
    `WITH candidate AS (
       SELECT id FROM receipt_uploads
       WHERE parse_attempts < $2
         AND (duplicate_resolution IS NULL OR duplicate_resolution = 'kept_both')
         AND (
           (status = 'awaiting_parser' AND parse_available_at <= now())
           OR (status = 'processing' AND lease_expires_at <= now())
         )
       ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE receipt_uploads AS uploads
       SET status = 'processing', parse_attempts = parse_attempts + 1,
         lease_token = $1, lease_expires_at = now() + interval '70 minutes',
         updated_at = now()
       FROM candidate WHERE uploads.id = candidate.id
       RETURNING uploads.id, bucket, object_key, content_type, parse_attempts, user_email, duplicate_resolution
     )
     SELECT * FROM claimed`,
    [token, maxAttempts],
  );
  return job;
}

async function downloadReceipt(
  job: Job,
  storage: ReturnType<typeof createReceiptStorage>,
): Promise<Buffer> {
  const object = await storage.send(
    new GetObjectCommand({ Bucket: job.bucket, Key: job.object_key }),
    { abortSignal: AbortSignal.timeout(60_000) },
  );
  if (!object.Body) {
    throw new Error('The stored receipt is missing its body.');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  const stream = object.Body.transformToWebStream();
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > maxUpload) {
      throw new InferenceTerminalError(
        413,
        'The stored receipt exceeds 15 MiB.',
      );
    }
    chunks.push(Buffer.from(chunk));
  }
  if (!length) {
    throw new InferenceTerminalError(400, 'The stored receipt is empty.');
  }
  return Buffer.concat(chunks, length);
}

async function processOne(
  database: DataSource,
  storage: ReturnType<typeof createReceiptStorage>,
  inference: InferenceRuntimeConfig,
) {
  const token = randomUUID();
  const job = await claim(database, token);
  if (!job) return false;

  let outcome:
    | { result: Receipt }
    | { error: string; terminal: boolean; retryAfterSec?: number };
  try {
    const body = await downloadReceipt(job, storage);
    const customSchema = job.user_email
      ? await resolveCustomSchemaFromDb(database, job.user_email).catch(
          () => null,
        )
      : null;
    if (job.content_type === 'application/pdf') {
      const pdf = await extractPdfDocument(body, maxPdfPages);
      const extracted = await extractPdfReceipt(inference.provider, {
        pdf,
        ocrModel: inference.ocrModel,
        structuringModel: inference.structuringModel,
        mode: inference.mode,
        customSchema,
      });
      // A preview outage must not discard a successful extraction or rerun inference.
      await storePagePreviews(storage, job, pdf.pages);
      outcome = { result: extracted.receipt };
    } else {
      const jpeg = await prepareReceiptJpeg(job.content_type, body);
      // Start OCR/VLM extraction first so network/model latency begins immediately,
      // and generate the human-display WebP concurrently in the background.
      const extractionPromise = extractReceipt(inference.provider, {
        mediaType: 'image/jpeg',
        body: jpeg,
        skipPrepare: true,
        ocrModel: inference.ocrModel,
        structuringModel: inference.structuringModel,
        mode: inference.mode,
        customSchema,
      });
      const displayPromise = prepareReceiptDisplayWebp(
        job.content_type,
        body,
      ).catch((error) => {
        console.warn(
          'Could not prepare the display receipt preview:',
          String(error).slice(0, 300),
        );
        return null;
      });
      let extracted: Awaited<typeof extractionPromise>;
      try {
        extracted = await extractionPromise;
      } finally {
        // Let any in-flight WASM work settle before claiming the next job.
        await displayPromise;
      }
      const display = await displayPromise;
      extracted.receipt.page_count = 1;
      extracted.receipt.source_content_type = job.content_type;
      // Preview outages must not discard a successful extraction or rerun OCR.
      await Promise.all([
        storePreview(storage, job, jpeg).catch(() => {
          console.warn('Could not store the processed receipt preview.');
        }),
        display
          ? storeDisplayPreview(storage, job, display.buffer).catch(() => {
              console.warn('Could not store the display receipt preview.');
            })
          : Promise.resolve(),
      ]);
      outcome = { result: extracted.receipt };
    }
  } catch (error) {
    if (error instanceof InferenceAuthorizationError) {
      await database.query(
        `UPDATE receipt_uploads
         SET status = 'awaiting_parser', parse_attempts = parse_attempts - 1,
           lease_token = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'processing'`,
        [job.id, token],
      );
      throw error;
    }
    if (error instanceof InferenceBusyError) {
      const retryAfterSec = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
      await database.query(
        `UPDATE receipt_uploads
         SET status = 'awaiting_parser', parse_attempts = parse_attempts - 1,
           lease_token = NULL, lease_expires_at = NULL,
           parse_available_at = now() + make_interval(secs => $3), updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'processing'`,
        [job.id, token, retryAfterSec],
      );
      await delay(error.retryAfterMs);
      return true;
    }
    if (error instanceof InferenceTerminalError) {
      outcome = { error: error.message, terminal: true };
    } else {
      outcome = {
        error: 'Receipt processing could not complete.',
        terminal: false,
      };
    }
  }

  if ('result' in outcome) {
    const header = outcome.result?.tickets?.[0];
    const tier2Match =
      job.user_email && job.duplicate_resolution !== 'kept_both' && header
        ? await findTier2Duplicate(database, {
            userEmail: job.user_email,
            excludeUploadId: job.id,
            vendorName: header.supermarket,
            purchaseDate: header.date,
            totalAmount: header.total_amount,
            currency: (header as { currency?: string }).currency,
          }).catch(() => null)
        : null;

    if (tier2Match) {
      await database.query(
        `UPDATE receipt_uploads
         SET status = 'saved', parse_result = $3::jsonb, parse_error = NULL,
           duplicate_reason = $4, duplicate_of_ticket_id = $5,
           duplicate_of_upload_id = COALESCE(duplicate_of_upload_id, $6),
           duplicate_resolution = 'pending',
           lease_token = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'processing'`,
        [
          job.id,
          token,
          JSON.stringify(outcome.result),
          tier2Match.duplicate_reason,
          tier2Match.duplicate_of_ticket_id,
          tier2Match.duplicate_of_upload_id,
        ],
      );
    } else {
      await database.query(
        `UPDATE receipt_uploads
         SET status = 'saved', parse_result = $3::jsonb, parse_error = NULL,
           lease_token = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'processing'`,
        [job.id, token, JSON.stringify(outcome.result)],
      );
    }
    return true;
  }

  const failed = outcome.terminal || job.parse_attempts >= maxAttempts;
  await database.query(
    `UPDATE receipt_uploads
     SET status = $3, parse_error = $4, lease_token = NULL, lease_expires_at = NULL,
       parse_available_at = now() + make_interval(secs => $5), updated_at = now()
     WHERE id = $1 AND lease_token = $2 AND status = 'processing'`,
    [
      job.id,
      token,
      failed ? 'failed' : 'awaiting_parser',
      outcome.error,
      outcome.retryAfterSec ??
        Math.min(15 * 2 ** (job.parse_attempts - 1), 300),
    ],
  );
  return true;
}

async function main() {
  for (const path of ['.env.local', '.env']) {
    if (existsSync(path)) process.loadEnvFile(path);
  }

  const inference = createInferenceProviderFromEnv();
  const connection = process.env.RECEIPT_WORKER_DATABASE_URL;
  if (!connection) throw new Error('Set RECEIPT_WORKER_DATABASE_URL.');

  const storage = createReceiptStorage();
  const database = new DataSource({ type: 'postgres', url: connection });
  await database.initialize();
  try {
    let stopping = false;
    const stop = () => {
      stopping = true;
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.info(
      `Receipt inference worker ready (provider=${inference.provider.name}, mode=${inference.mode}, ocr=${inference.ocrModel}, structuring=${inference.structuringModel}).`,
    );
    while (!stopping) {
      try {
        const processed = await processOne(database, storage, inference);
        if (!processed) await delay(5000);
      } catch (error) {
        if (error instanceof InferenceAuthorizationError) throw error;
        console.error(
          'The receipt queue could not be updated. Retrying in 15 seconds.',
        );
        await delay(15000);
      }
    }
  } finally {
    await inference.provider.close();
    storage.destroy();
    await database.destroy();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  if (
    message.startsWith('Set RECEIPT_') ||
    message.startsWith('RECEIPT_INFERENCE_') ||
    message === 'Receipt object storage is not configured.'
  ) {
    console.error(message);
  } else {
    console.error(
      'The receipt worker could not start. Check its database and storage configuration.',
    );
  }
  process.exitCode = 1;
});
