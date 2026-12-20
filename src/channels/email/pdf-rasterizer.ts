import { createCanvas } from '@napi-rs/canvas';
import { dirname, join } from 'node:path';
import type { PDFPageProxy } from 'pdfjs-dist';

const MAX_IMAGE_PIXELS = 32_000_000;
const MAX_EDGE = 2400;

const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const pdfAssets = (folder: string) =>
  join(pdfRoot, folder).replaceAll('\\', '/') + '/';

export type RasterizedPdfPage = {
  pageNumber: number;
  buffer: Buffer;
};

export async function rasterizePdfToJpegs(
  pdfBytes: Buffer,
  maxPages = 20,
): Promise<RasterizedPdfPage[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { AnnotationMode, getDocument, VerbosityLevel } = pdfjs;

  const loading = getDocument({
    data: Uint8Array.from(pdfBytes),
    standardFontDataUrl: pdfAssets('standard_fonts'),
    cMapUrl: pdfAssets('cmaps'),
    iccUrl: pdfAssets('iccs'),
    wasmUrl: pdfAssets('wasm'),
    verbosity: VerbosityLevel.ERRORS,
    stopAtErrors: false,
    maxImageSize: MAX_IMAGE_PIXELS,
    canvasMaxAreaInBytes: MAX_IMAGE_PIXELS * 4,
  });

  try {
    const pdf = await loading.promise;
    const totalPages = Math.min(pdf.numPages, Math.max(1, maxPages));
    const pages: RasterizedPdfPage[] = [];

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const page = (await pdf.getPage(pageNumber)) as unknown as PDFPageProxy;
      try {
        const original = page.getViewport({ scale: 1 });
        const maxDim = Math.max(original.width, original.height);
        if (!Number.isFinite(maxDim) || maxDim <= 0) continue;

        const scale = Math.min(3, MAX_EDGE / maxDim);
        const width = Math.max(1, Math.ceil(original.width * scale));
        const height = Math.max(1, Math.ceil(original.height * scale));
        const canvas = createCanvas(width, height);

        await page.render({
          canvas: null,
          canvasContext: canvas.getContext(
            '2d',
          ) as unknown as CanvasRenderingContext2D,
          viewport: page.getViewport({ scale }),
          annotationMode: AnnotationMode.DISABLE,
          background: '#fff',
        }).promise;

        const buffer = await canvas.encode('jpeg', 92);
        pages.push({ pageNumber, buffer: Buffer.from(buffer) });
      } finally {
        page.cleanup();
      }
    }

    return pages;
  } finally {
    await loading.destroy();
  }
}
