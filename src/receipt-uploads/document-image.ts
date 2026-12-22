import { createCanvas } from '@napi-rs/canvas';
import { dirname, join } from 'node:path';
import type { PDFPageProxy } from 'pdfjs-dist';
import sharp from 'sharp';
import { InferenceTerminalError } from './inference-provider';

const maxImagePixels = 32_000_000;
const maxEdge = 3200;
const pdfPreviewMaxEdge = 2400;
const minNativePageTextChars = 40;
const minSupplementalPageTextChars = 10;
const formats = new Map([
  ['image/jpeg', 'jpeg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

export type ExtractedPdfPage = {
  pageNumber: number;
  text: string;
  hasNativeText: boolean;
  jpeg: Buffer;
};

export type ExtractedPdfDocument = {
  totalPages: number;
  processedPages: number;
  title: string | null;
  pages: ExtractedPdfPage[];
};

const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const pdfAssets = (folder: string) =>
  join(pdfRoot, folder).replaceAll('\\', '/') + '/';
type Bounds = [left: number, top: number, right: number, bottom: number];

function applyPoint(
  transform: number[],
  x: number,
  y: number,
): [number, number] {
  return [
    transform[0] * x + transform[2] * y + transform[4],
    transform[1] * x + transform[3] * y + transform[5],
  ];
}

async function loadPdfJs() {
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

async function scanBounds(
  page: PDFPageProxy,
  pdfjs: Awaited<ReturnType<typeof loadPdfJs>>,
): Promise<Bounds | undefined> {
  // CamScanner places the receipt and a much smaller watermark on the same page.
  // Crop only when two simple image operations make that layout unambiguous.
  const { AnnotationMode, OPS, Util } = pdfjs;
  const { fnArray, argsArray } = await page.getOperatorList({
    annotationMode: AnnotationMode.DISABLE,
  });
  const viewport = page.getViewport({ scale: 1 });
  let matrix = viewport.transform;
  const stack: number[][] = [];
  const images: Bounds[] = [];
  for (const [index, operation] of fnArray.entries()) {
    switch (operation) {
      case OPS.save:
        stack.push(matrix);
        break;
      case OPS.restore:
        matrix = stack.pop() ?? viewport.transform;
        break;
      case OPS.transform:
        matrix = Util.transform(matrix, argsArray[index]);
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject: {
        if (images.length === 2) return;
        const points = [
          applyPoint(matrix, 0, 0),
          applyPoint(matrix, 0, 1),
          applyPoint(matrix, 1, 0),
          applyPoint(matrix, 1, 1),
        ];
        const x = points.map(([point]) => point);
        const y = points.map(([, point]) => point);
        images.push([
          Math.min(...x),
          Math.min(...y),
          Math.max(...x),
          Math.max(...y),
        ]);
        break;
      }
      case OPS.paintImageXObjectRepeat:
      case OPS.paintInlineImageXObjectGroup:
      case OPS.paintFormXObjectBegin:
        return;
    }
  }
  if (images.length !== 2) return;

  const area = ([x, y, right, bottom]: Bounds) => (right - x) * (bottom - y);
  const [large, small] = images.sort((a, b) => area(b) - area(a));
  if (area(small) >= area(large) / 50) return;
  const [left, top, right, bottom] = large;
  const crop: Bounds = [
    Math.max(0, left),
    Math.max(0, top),
    Math.min(viewport.width, right),
    Math.min(viewport.height, bottom),
  ];
  if (crop.every(Number.isFinite) && crop[0] < crop[2] && crop[1] < crop[3]) {
    return crop;
  }
}

type RawPdfTextItem = {
  str?: string;
  transform?: number[];
  width?: number;
};

export function reconstructPdfPageText(items: RawPdfTextItem[]): string {
  const positioned = items
    .filter(
      (item): item is { str: string; transform: number[]; width?: number } =>
        typeof item.str === 'string' &&
        item.str.trim().length > 0 &&
        Array.isArray(item.transform) &&
        item.transform.length >= 6 &&
        Number.isFinite(item.transform[4]) &&
        Number.isFinite(item.transform[5]),
    )
    .map((item) => ({
      text: item.str.trim(),
      x: item.transform[4],
      y: item.transform[5],
      width:
        typeof item.width === 'number' && Number.isFinite(item.width)
          ? item.width
          : 0,
    }));

  if (!positioned.length) return '';

  // Sort top-to-bottom (higher Y first in PDF coordinates), then left-to-right.
  positioned.sort((a, b) => {
    if (Math.abs(b.y - a.y) > 3.5) return b.y - a.y;
    return a.x - b.x;
  });

  const rows: Array<{
    y: number;
    parts: Array<{ x: number; width: number; text: string }>;
  }> = [];
  for (const item of positioned) {
    const existing = rows.find((row) => Math.abs(row.y - item.y) <= 3.5);
    if (existing) {
      existing.parts.push({ x: item.x, width: item.width, text: item.text });
    } else {
      rows.push({
        y: item.y,
        parts: [{ x: item.x, width: item.width, text: item.text }],
      });
    }
  }

  return rows
    .sort((a, b) => b.y - a.y)
    .map((row) => {
      const sorted = row.parts.sort((a, b) => a.x - b.x);
      let line = '';
      for (let i = 0; i < sorted.length; i++) {
        const part = sorted[i];
        if (i === 0) {
          line = part.text;
          continue;
        }
        const prev = sorted[i - 1];
        const gap = part.x - (prev.x + prev.width);
        // Preserve wide table-column separations so empty cells (e.g. "-")
        // do not visually fuse into adjacent currency amounts.
        line += gap >= 18 ? ` | ${part.text}` : ` ${part.text}`;
      }
      return line.replace(/[ \t]{2,}/g, ' ').trim();
    })
    .filter(Boolean)
    .join('\n');
}

async function renderPdfPage(
  page: PDFPageProxy,
  pdfjs: Awaited<ReturnType<typeof loadPdfJs>>,
  edgeLimit = maxEdge,
): Promise<Buffer> {
  const { AnnotationMode } = pdfjs;
  const original = page.getViewport({ scale: 1 });
  const [left, top, right, bottom] = (await scanBounds(page, pdfjs)) ?? [
    0,
    0,
    original.width,
    original.height,
  ];
  const width = right - left;
  const height = bottom - top;
  const scale = Math.min(3.5, edgeLimit / Math.max(width, height));
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new InferenceTerminalError(
      422,
      'The PDF page has invalid dimensions.',
    );
  }
  const canvas = createCanvas(
    Math.max(1, Math.ceil(width * scale)),
    Math.max(1, Math.ceil(height * scale)),
  );
  await page.render({
    canvas: null,
    canvasContext: canvas.getContext(
      '2d',
    ) as unknown as CanvasRenderingContext2D,
    viewport: page.getViewport({ scale }),
    transform: [1, 0, 0, 1, -left * scale, -top * scale],
    annotationMode: AnnotationMode.DISABLE,
    background: '#fff',
  }).promise;

  return await canvas.encode('jpeg', 92);
}

export async function extractPdfDocument(
  body: Buffer,
  maxPages = 20,
): Promise<ExtractedPdfDocument> {
  const pdfjs = await loadPdfJs();
  const { getDocument, PasswordException, VerbosityLevel } = pdfjs;
  const loading = getDocument({
    data: Uint8Array.from(body),
    standardFontDataUrl: pdfAssets('standard_fonts'),
    cMapUrl: pdfAssets('cmaps'),
    iccUrl: pdfAssets('iccs'),
    wasmUrl: pdfAssets('wasm'),
    verbosity: VerbosityLevel.ERRORS,
    stopAtErrors: false,
    maxImageSize: maxImagePixels,
    canvasMaxAreaInBytes: maxImagePixels * 4,
  });

  try {
    const pdf = await loading.promise;
    if (pdf.numPages < 1) {
      throw new InferenceTerminalError(422, 'The PDF contains no pages.');
    }

    let title: string | null = null;
    try {
      const metadata = await pdf.getMetadata();
      const rawTitle = (metadata?.info as { Title?: unknown } | undefined)
        ?.Title;
      if (typeof rawTitle === 'string') {
        const cleaned = rawTitle.replace(/\s+/g, ' ').trim();
        if (cleaned) title = cleaned.slice(0, 160);
      }
    } catch {
      title = null;
    }

    const processedPages = Math.min(pdf.numPages, Math.max(1, maxPages));
    const rawPages: Array<{
      pageNumber: number;
      text: string;
      charCount: number;
      jpeg: Buffer;
    }> = [];

    for (let pageNumber = 1; pageNumber <= processedPages; pageNumber++) {
      const page = (await pdf.getPage(pageNumber)) as unknown as PDFPageProxy;
      try {
        const content = await page.getTextContent();
        const text = reconstructPdfPageText(
          (content.items ?? []) as RawPdfTextItem[],
        );
        const charCount = text.replace(/\s+/g, '').length;
        const jpeg = await renderPdfPage(page, pdfjs, pdfPreviewMaxEdge);
        rawPages.push({ pageNumber, text, charCount, jpeg });
      } finally {
        page.cleanup();
      }
    }

    const hasStrongNativeDocument = rawPages.some(
      (page) => page.charCount >= minNativePageTextChars * 2,
    );

    const pages: ExtractedPdfPage[] = rawPages.map((page) => ({
      pageNumber: page.pageNumber,
      text: page.text,
      hasNativeText:
        page.charCount >= minNativePageTextChars ||
        (hasStrongNativeDocument &&
          page.charCount >= minSupplementalPageTextChars),
      jpeg: page.jpeg,
    }));

    return {
      totalPages: pdf.numPages,
      processedPages,
      title,
      pages,
    };
  } catch (error) {
    if (error instanceof InferenceTerminalError) throw error;
    if (error instanceof PasswordException) {
      throw new InferenceTerminalError(422, 'Use an unencrypted PDF.');
    }
    throw new InferenceTerminalError(422, 'The PDF could not be rendered.');
  } finally {
    await loading.destroy();
  }
}

async function renderPdf(
  body: Buffer,
  pageNumber: number,
  edgeLimit = maxEdge,
): Promise<Buffer> {
  const pdfjs = await loadPdfJs();
  const { getDocument, PasswordException, VerbosityLevel } = pdfjs;
  const loading = getDocument({
    data: Uint8Array.from(body),
    standardFontDataUrl: pdfAssets('standard_fonts'),
    cMapUrl: pdfAssets('cmaps'),
    iccUrl: pdfAssets('iccs'),
    wasmUrl: pdfAssets('wasm'),
    verbosity: VerbosityLevel.ERRORS,
    stopAtErrors: true,
    maxImageSize: maxImagePixels,
    canvasMaxAreaInBytes: maxImagePixels * 4,
  });
  try {
    const pdf = await loading.promise;
    if (pageNumber > pdf.numPages) {
      throw new InferenceTerminalError(
        422,
        'The requested PDF page does not exist.',
      );
    }
    const page = (await pdf.getPage(pageNumber)) as unknown as PDFPageProxy;
    try {
      return await renderPdfPage(page, pdfjs, edgeLimit);
    } finally {
      page.cleanup();
    }
  } catch (error) {
    if (error instanceof InferenceTerminalError) throw error;
    if (error instanceof PasswordException) {
      throw new InferenceTerminalError(422, 'Use an unencrypted PDF.');
    }
    throw new InferenceTerminalError(422, 'The PDF could not be rendered.');
  } finally {
    await loading.destroy();
  }
}

async function correctPerspective(image: sharp.Sharp) {
  const { rectifyPhoto } = await import('./receipt-geometry.mjs');
  const { data, info } = await image
    .clone()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const page = rectifyPhoto(data, info.width, info.height);
  if (!page) return;
  const { width, height } = page;
  const rectified = sharp(page.data, { raw: { width, height, channels: 3 } });
  // Infer reading direction from the left-aligned descriptions. After a
  // clockwise turn the bottom edge of a landscape strip becomes its left.
  const landscape = width > height;
  const gray = await rectified.clone().greyscale().raw().toBuffer();
  let first = 0,
    last = 0;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] >= 150) continue;
    const pos = landscape
      ? Math.floor(i / width) / height
      : (i % width) / width;
    if (pos > 0.1 && pos < 0.3) first++;
    if (pos > 0.7 && pos < 0.9) last++;
  }
  const reverse = last > first * 1.5 && last > gray.length * 0.004;
  const turn = landscape ? (first > last * 1.5 ? 270 : 90) : reverse ? 180 : 0;
  return rectified
    .rotate(turn)
    .resize(maxEdge, maxEdge, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .greyscale()
    .normalize()
    .jpeg({ quality: 95 })
    .toBuffer();
}

// Only reframe long, bright paper isolated against a dark background.
// Keep the full image if the boundary or the direction of print is unclear.
async function sidewaysReceipt(image: sharp.Sharp) {
  const { data, info } = await image
    .clone()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width < 500 || info.width <= info.height) return;
  // Sharp trims before thresholding. Count actual bright pixels instead,
  // so JPEG noise and isolated highlights cannot expand the paper bounds.
  const rows = new Uint32Array(info.height);
  const columns = new Uint32Array(info.width);
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[y * info.width + x] > 150) {
        rows[y]++;
        columns[x]++;
      }
    }
  }
  const hasPaper = (span: number) => (count: number) => count > span * 0.01;
  const left = columns.findIndex(hasPaper(info.height));
  const top = rows.findIndex(hasPaper(info.width));
  if (left < 0 || top < 0) return;
  const width = columns.findLastIndex(hasPaper(info.height)) - left + 1;
  const height = rows.findLastIndex(hasPaper(info.width)) - top + 1;
  if (
    width < height * 2 ||
    width < info.width * 0.6 ||
    height < 120 ||
    height > info.height * 0.85
  )
    return;
  // In a left-aligned receipt the description column carries more ink
  // than the price column. Ignore the shadow along the paper edges.
  let upper = 0,
    lower = 0,
    paper = 0;
  for (let y = 0; y < height; y++) {
    const row = (top + y) * info.width + left;
    const fraction = y / height;
    for (let x = 0; x < width; x++) {
      const pixel = data[row + x];
      if (pixel > 150) paper++;
      if (pixel <= 60 || pixel >= 150) continue;
      if (fraction > 0.1 && fraction < 0.3) upper++;
      if (fraction > 0.7 && fraction < 0.9) lower++;
    }
  }
  if (
    paper < width * height * 0.75 ||
    Math.max(upper, lower) < width * height * 0.004 ||
    Math.max(upper, lower) < 1.5 * Math.min(upper, lower)
  )
    return;
  const crop = await image
    .clone()
    .extract({ left, top, width, height })
    .png()
    .toBuffer();
  return sharp(crop)
    .rotate(lower > upper ? 90 : 270)
    .resize({
      width: Math.min(
        Math.max(height, 580),
        Math.floor((maxEdge * height) / width),
      ),
    })
    .greyscale()
    .linear(1.65, -83)
    .jpeg({ quality: 95 })
    .toBuffer();
}

export async function prepareReceiptJpeg(
  contentType: string,
  body: Buffer,
  page = 1,
): Promise<Buffer> {
  if (contentType === 'application/pdf') {
    return renderPdf(body, page);
  }
  const expectedFormat = formats.get(contentType);
  if (!expectedFormat) {
    throw new InferenceTerminalError(
      415,
      'Send a JPEG, PNG, WebP, or PDF receipt.',
    );
  }
  const image = sharp(body, { limitInputPixels: maxImagePixels });
  try {
    const metadata = await image.metadata();
    if (metadata.format !== expectedFormat) {
      throw new InferenceTerminalError(
        422,
        'The file does not match its declared image type.',
      );
    }
    const prepared = image
      .autoOrient()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' });
    const corrected =
      Math.max(metadata.width, metadata.height) >= 500
        ? await correctPerspective(prepared).catch((error) => {
            console.warn(
              'Falling back to camera orientation:',
              String(error).slice(0, 300),
            );
            return undefined;
          })
        : undefined;
    if (corrected) return corrected;
    const photo =
      metadata.width > metadata.height || metadata.orientation > 4
        ? await sidewaysReceipt(prepared)
        : undefined;
    return (
      photo ??
      (await prepared.greyscale().normalize().jpeg({ quality: 92 }).toBuffer())
    );
  } catch (error) {
    if (error instanceof InferenceTerminalError) throw error;
    if (error instanceof Error && error.message.includes('pixel limit')) {
      throw new InferenceTerminalError(
        413,
        'The image exceeds the 32 megapixel limit.',
      );
    }
    throw new InferenceTerminalError(422, 'The image could not be decoded.');
  }
}

export async function prepareImage(
  contentType: string,
  body: Buffer,
  page = 1,
) {
  return (await prepareReceiptJpeg(contentType, body, page)).toString('base64');
}

export async function renderPdfFirstPageForHash(
  body: Buffer,
): Promise<Buffer | null> {
  try {
    return await renderPdf(body, 1, 512);
  } catch {
    return null;
  }
}
