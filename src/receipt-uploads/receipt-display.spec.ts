import sharp from 'sharp';
import { prepareReceiptJpeg } from './document-image';
import {
  prepareReceiptDisplayWebp,
  refinePaperQuadSafe,
} from './receipt-display';

async function makeDarkBackgroundReceipt() {
  return sharp(
    Buffer.from(`<svg width="1400" height="1000">
      <rect width="1400" height="1000" fill="#121212"/>
      <polygon points="80,280 1320,265 1335,660 90,675" fill="#d8d8d8"/>
      <circle cx="200" cy="470" r="55" fill="#181818"/>
      <rect x="320" y="340" width="820" height="18" fill="#444444"/>
      <rect x="320" y="400" width="760" height="16" fill="#777777"/>
      <rect x="320" y="460" width="680" height="14" fill="#9a9a9a"/>
      <rect x="320" y="520" width="840" height="18" fill="#333333"/>
      <rect x="320" y="585" width="700" height="15" fill="#555555"/>
    </svg>`),
  )
    .jpeg({ quality: 88 })
    .toBuffer();
}

async function makeWhiteTableReceipt() {
  // Light/white table with a subtle paper edge shadow and receipt-like text blocks.
  const rows: string[] = [];
  for (let i = 0; i < 18; i++) {
    const y = 170 + i * 44;
    rows.push(
      `<rect x="300" y="${y}" width="180" height="10" fill="#2c2c2c"/>`,
      `<rect x="610" y="${y}" width="80" height="10" fill="#555555"/>`,
    );
  }
  return sharp(
    Buffer.from(`<svg width="1000" height="1200">
      <rect width="1000" height="1200" fill="#e6e6e6"/>
      <rect x="260" y="90" width="480" height="1010" fill="#f3f3f3" stroke="#bcbcbc" stroke-width="4"/>
      ${rows.join('\n')}
    </svg>`),
  )
    .jpeg({ quality: 88 })
    .toBuffer();
}

describe('prepareReceiptDisplayWebp (B-Fast-800)', () => {
  jest.setTimeout(30_000);

  it('produces a valid WebP (width <= 800) on a dark-background receipt without altering prepareReceiptJpeg', async () => {
    const input = await makeDarkBackgroundReceipt();
    const baselineJpegBefore = await prepareReceiptJpeg('image/jpeg', input);
    const display = await prepareReceiptDisplayWebp('image/jpeg', input);
    const baselineJpegAfter = await prepareReceiptJpeg('image/jpeg', input);

    expect(display).not.toBeNull();
    expect(display!.mimeType).toBe('image/webp');
    expect(display!.buffer.length).toBeGreaterThan(0);
    expect(display!.width).toBeLessThanOrEqual(800);
    expect(display!.height).toBeGreaterThan(display!.width);

    const meta = await sharp(display!.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(display!.width);
    expect(meta.height).toBe(display!.height);

    // Ensure OCR JPEG pipeline output is byte-for-byte identical.
    const jpegMeta = await sharp(baselineJpegBefore).metadata();
    expect(jpegMeta.format).toBe('jpeg');
    expect(baselineJpegAfter.equals(baselineJpegBefore)).toBe(true);
  });

  it('produces a valid WebP (width <= 800) safely on a light/white-table receipt', async () => {
    const input = await makeWhiteTableReceipt();
    const display = await prepareReceiptDisplayWebp('image/jpeg', input);

    expect(display).not.toBeNull();
    expect(display!.mimeType).toBe('image/webp');
    expect(display!.buffer.length).toBeGreaterThan(0);
    expect(display!.width).toBeLessThanOrEqual(800);

    const meta = await sharp(display!.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(800);
  });

  it('skips quad refinement for non-paper detections and does not expand onto warm wood tables', () => {
    const quad = [
      { x: 100, y: 50 },
      { x: 300, y: 50 },
      { x: 300, y: 550 },
      { x: 100, y: 550 },
    ];
    // Guided / text methods must return the quad untouched.
    const dummyMat = { cols: 400, rows: 600, data: new Uint8Array(400 * 600 * 3) };
    expect(refinePaperQuadSafe(dummyMat, quad, 'guided')).toBe(quad);
    expect(refinePaperQuadSafe(dummyMat, quad, 'text')).toBe(quad);

    // Warm oak wood background (R=155, G=120, B=80 -> high chroma) surrounding neutral white paper (210,210,210).
    const cols = 400;
    const rows = 600;
    const data = new Uint8Array(cols * rows * 3);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const o = (y * cols + x) * 3;
        const inside = x >= 100 && x <= 300 && y >= 50 && y <= 550;
        data[o] = inside ? 210 : 155;
        data[o + 1] = inside ? 210 : 120;
        data[o + 2] = inside ? 210 : 80;
      }
    }
    const refined = refinePaperQuadSafe({ cols, rows, data }, quad, 'paper');
    expect(Math.abs(refined[0].x - quad[0].x)).toBeLessThanOrEqual(2);
    expect(Math.abs(refined[1].x - quad[1].x)).toBeLessThanOrEqual(2);
  });

  it('returns null gracefully for non-image inputs like PDFs or mismatched content types', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');
    await expect(
      prepareReceiptDisplayWebp('application/pdf', pdfBytes),
    ).resolves.toBeNull();

    const jpeg = await makeDarkBackgroundReceipt();
    await expect(
      prepareReceiptDisplayWebp('image/png', jpeg),
    ).resolves.toBeNull();
    await expect(
      prepareReceiptDisplayWebp('image/jpeg', Buffer.alloc(0)),
    ).resolves.toBeNull();
  });
});
