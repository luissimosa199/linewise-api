import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';

export function previewKey(originalKey: string) {
  return originalKey + '.processed.jpg';
}

export function pagePreviewKey(originalKey: string, pageNumber = 1) {
  return pageNumber <= 1
    ? previewKey(originalKey)
    : `${originalKey}.page-${pageNumber}.jpg`;
}

export function displayPreviewKey(originalKey: string) {
  return originalKey + '.display.webp';
}

export async function storePreview(
  storage: S3Client,
  job: { bucket: string; object_key: string },
  jpeg: Buffer,
  pageNumber = 1,
) {
  // Keep the response below the web proxy's payload limit.
  const body =
    jpeg.length <= 4 * 1024 * 1024
      ? jpeg
      : await sharp(jpeg)
          .resize(2000, 2000, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
  await storage.send(
    new PutObjectCommand({
      Bucket: job.bucket,
      Key: pagePreviewKey(job.object_key, pageNumber),
      ContentType: 'image/jpeg',
      CacheControl: 'private, no-store',
      Body: body,
    }),
    { abortSignal: AbortSignal.timeout(30000) },
  );
}

export async function storePagePreviews(
  storage: S3Client,
  job: { bucket: string; object_key: string },
  pages: Array<{ pageNumber: number; jpeg: Buffer }>,
) {
  for (const page of pages) {
    await storePreview(storage, job, page.jpeg, page.pageNumber).catch(() => {
      console.warn(
        `Could not store processed preview for page ${page.pageNumber}.`,
      );
    });
  }
}

export async function storeDisplayPreview(
  storage: S3Client,
  job: { bucket: string; object_key: string },
  webp: Buffer,
) {
  const body =
    webp.length <= 4 * 1024 * 1024
      ? webp
      : await sharp(webp)
          .resize(800, 3200, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 75, effort: 2 })
          .toBuffer();
  await storage.send(
    new PutObjectCommand({
      Bucket: job.bucket,
      Key: displayPreviewKey(job.object_key),
      ContentType: 'image/webp',
      CacheControl: 'private, no-store',
      Body: body,
    }),
    { abortSignal: AbortSignal.timeout(30000) },
  );
}

export function createReceiptStorage() {
  const endpoint = process.env.AWS_ENDPOINT_URL_S3;
  const region = process.env.AWS_REGION;
  const accessKeyId =
    process.env.RECEIPT_AWS_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey =
    process.env.RECEIPT_AWS_SECRET_ACCESS_KEY ||
    process.env.AWS_SECRET_ACCESS_KEY;
  if (!endpoint || !region || !accessKeyId || !secretAccessKey) {
    throw new Error('Receipt object storage is not configured.');
  }
  return new S3Client({
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
}
