import sharp from 'sharp';

const maxImagePixels = 32_000_000;
const maxDecodeEdge = 3200;
const maxDisplayWidth = 800;
const maxUpscaleFactor = 2.0;
const bgKernelBase = 49;
const claheClipLimit = 1.6;
const webpQuality = 82;
const webpEffort = 2;

const supportedImageFormats = new Map<string, string>([
  ['image/jpeg', 'jpeg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

export type DisplayImageResult = {
  buffer: Buffer;
  mimeType: 'image/webp';
  width: number;
  height: number;
};

type Point = { x: number; y: number };

let cvPromise: Promise<any> | null = null;
async function loadOpenCv() {
  if (!cvPromise) {
    cvPromise = import('@techstark/opencv-js').then((mod: any) =>
      Promise.resolve(mod.default ?? mod),
    );
  }
  return cvPromise;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Refine a 4-corner polygon detected by findPaper() on dark/contrasting tables so
 * slightly bowed receipt edges are not clipped by a straight chord.
 *
 * Safety guards:
 * - Only runs when `method === 'paper'`. Skips `'guided'` / `'text'` (light/white tables)
 *   to guarantee zero over-expansion on low-contrast backgrounds.
 * - Requires pixels immediately outside an edge to remain neutral-chroma white paper
 *   before expanding, and requires a real contrast/chroma drop-off within maxPush,
 *   preventing expansion onto warm wood tables or white surfaces.
 */
export function refinePaperQuadSafe(
  rgbMat: { cols: number; rows: number; data: Uint8Array },
  points: Point[],
  method: string,
): Point[] {
  if (method !== 'paper' || points.length !== 4) {
    return points;
  }

  const cols = rgbMat.cols;
  const rows = rgbMat.rows;
  const rgb = rgbMat.data;

  const sampleAt = (x: number, y: number) => {
    const ix = Math.max(0, Math.min(cols - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(rows - 1, Math.round(y)));
    const o = (iy * cols + ix) * 3;
    const r = rgb[o];
    const g = rgb[o + 1];
    const b = rgb[o + 2];
    const luma = (r * 77 + g * 150 + b * 29) >> 8;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    return { luma, chroma };
  };

  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const lumas: number[] = [];
  const chromas: number[] = [];
  for (let fy = -0.3; fy <= 0.3; fy += 0.1) {
    for (let fx = -0.3; fx <= 0.3; fx += 0.1) {
      const x =
        cx +
        fx * (points[1].x - points[0].x) +
        fy * (points[3].x - points[0].x);
      const y =
        cy +
        fx * (points[1].y - points[0].y) +
        fy * (points[3].y - points[0].y);
      if (x >= 0 && x < cols && y >= 0 && y < rows) {
        const s = sampleAt(x, y);
        lumas.push(s.luma);
        chromas.push(s.chroma);
      }
    }
  }
  lumas.sort((a, b) => a - b);
  chromas.sort((a, b) => a - b);
  const paperMed = lumas.length ? lumas[Math.floor(lumas.length * 0.65)] : 180;
  const paperChroma = chromas.length
    ? chromas[Math.floor(chromas.length * 0.75)]
    : 15;
  const maxPaperChroma = Math.min(34, paperChroma + 16);
  const minPaperLuma = Math.max(95, Math.round(paperMed * 0.68));

  const shortSide = Math.min(
    Math.max(distance(points[0], points[1]), distance(points[2], points[3])),
    Math.max(distance(points[1], points[2]), distance(points[3], points[0])),
  );
  const maxPush = Math.round(shortSide * 0.16);
  if (maxPush < 4) return points;

  const isPaperPixel = (
    s: { luma: number; chroma: number },
    localPaperLuma: number,
  ) =>
    s.luma >= Math.max(minPaperLuma, localPaperLuma - 28) &&
    s.chroma <= maxPaperChroma;

  const lines: Array<{ nx: number; ny: number; c: number }> = [];

  for (let i = 0; i < 4; i++) {
    const p0 = points[i];
    const p1 = points[(i + 1) % 4];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy) || 1;
    let nx = -dy / len;
    let ny = dx / len;
    const mx = (p0.x + p1.x) / 2;
    const my = (p0.y + p1.y) / 2;
    if ((mx - cx) * nx + (my - cy) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    const stations: Array<{ u: number; reach: number }> = [];
    for (let k = 1; k <= 24; k++) {
      const u = k / 25;
      const bx = p0.x + dx * u;
      const by = p0.y + dy * u;
      const ix = bx - nx * 4;
      const iy = by - ny * 4;
      if (ix < 0 || ix >= cols || iy < 0 || iy >= rows) continue;
      const inside = sampleAt(ix, iy);
      if (inside.luma < minPaperLuma || inside.chroma > maxPaperChroma) {
        continue;
      }

      let reach = 0;
      let hitBg = false;
      for (let d = 1; d <= maxPush; d++) {
        const sx = bx + nx * d;
        const sy = by + ny * d;
        if (sx < 0 || sx >= cols || sy < 0 || sy >= rows) break;
        const cur = sampleAt(sx, sy);
        if (isPaperPixel(cur, inside.luma)) {
          reach = d;
        } else {
          const next = sampleAt(bx + nx * (d + 1), by + ny * (d + 1));
          const contrastDrop =
            inside.luma - cur.luma >= 35 || cur.chroma >= maxPaperChroma + 10;
          if (!isPaperPixel(next, inside.luma) && contrastDrop) {
            hitBg = true;
            break;
          }
        }
      }
      if (hitBg && reach >= 2 && reach < maxPush - 2) {
        stations.push({ u, reach });
      }
    }

    if (stations.length >= 6) {
      const n = stations.length;
      const meanU = stations.reduce((s, p) => s + p.u, 0) / n;
      const meanR = stations.reduce((s, p) => s + p.reach, 0) / n;
      let num = 0;
      let den = 0;
      for (const st of stations) {
        num += (st.u - meanU) * (st.reach - meanR);
        den += (st.u - meanU) * (st.u - meanU);
      }
      const slope = den > 1e-6 ? num / den : 0;
      const intercept = meanR - slope * meanU;
      const residuals = stations
        .map((st) => st.reach - (intercept + slope * st.u))
        .sort((a, b) => a - b);
      const pad =
        Math.max(0, residuals[Math.floor(residuals.length * 0.92)]) + 1.5;

      const r0 = Math.max(0, Math.min(maxPush, intercept + pad));
      const r1 = Math.max(0, Math.min(maxPush, intercept + slope + pad));
      const q0 = { x: p0.x + nx * r0, y: p0.y + ny * r0 };
      const q1 = { x: p1.x + nx * r1, y: p1.y + ny * r1 };
      const qdx = q1.x - q0.x;
      const qdy = q1.y - q0.y;
      const qlen = Math.hypot(qdx, qdy) || 1;
      let qnx = -qdy / qlen;
      let qny = qdx / qlen;
      if (qnx * nx + qny * ny < 0) {
        qnx = -qnx;
        qny = -qny;
      }
      lines.push({ nx: qnx, ny: qny, c: qnx * q0.x + qny * q0.y });
    } else {
      lines.push({ nx, ny, c: nx * p0.x + ny * p0.y });
    }
  }

  const intersect = (
    l1: { nx: number; ny: number; c: number },
    l2: { nx: number; ny: number; c: number },
  ): Point | null => {
    const det = l1.nx * l2.ny - l1.ny * l2.nx;
    if (Math.abs(det) < 1e-4) return null;
    return {
      x: Math.max(0, Math.min(cols - 1, (l1.c * l2.ny - l1.ny * l2.c) / det)),
      y: Math.max(0, Math.min(rows - 1, (l1.nx * l2.c - l1.c * l2.nx) / det)),
    };
  };

  const refined = [
    intersect(lines[3], lines[0]),
    intersect(lines[0], lines[1]),
    intersect(lines[1], lines[2]),
    intersect(lines[2], lines[3]),
  ];
  if (refined.some((p): p is null => p === null)) {
    return points;
  }
  return refined as Point[];
}

/**
 * Generate a human-display-optimized WebP preview (`B-Fast-800` / Faint-Ink Boost).
 *
 * Strictly decoupled from `prepareReceiptJpeg()` so the OCR/VLM extraction pipeline
 * remains untouched. Returns `null` for non-image inputs (e.g. PDFs) or invalid images
 * so callers can cleanly fall back to the existing JPEG preview.
 */
export async function prepareReceiptDisplayWebp(
  contentType: string,
  body: Buffer,
): Promise<DisplayImageResult | null> {
  const expectedFormat = supportedImageFormats.get(contentType);
  if (!expectedFormat || !body?.length) {
    return null;
  }

  const image = sharp(body, { limitInputPixels: maxImagePixels });
  const metadata = await image.metadata().catch(() => null);
  if (
    !metadata ||
    metadata.format !== expectedFormat ||
    !metadata.width ||
    !metadata.height
  ) {
    return null;
  }

  const [cv, { findPaper }] = await Promise.all([
    loadOpenCv(),
    import('./receipt-geometry.mjs'),
  ]);

  // Decode 1000px sRGB for paper detection + 3200px-capped 1-channel grayscale in parallel.
  const base = image.autoOrient().flatten({ background: '#fff' });
  const [smallRgb, fullGray] = await Promise.all([
    base
      .clone()
      .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true }),
    base
      .clone()
      .resize(maxDecodeEdge, maxDecodeEdge, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .toColourspace('b-w')
      .raw()
      .toBuffer({ resolveWithObject: true }),
  ]);

  const smMat = cv.matFromArray(
    smallRgb.info.height,
    smallRgb.info.width,
    cv.CV_8UC3,
    smallRgb.data,
  );
  let refinedSmallPts: Point[] | null = null;
  let method = 'frame';
  try {
    if (Math.max(metadata.width, metadata.height) >= 500) {
      const detected = findPaper(smMat);
      method = detected.method;
      if (detected.points && method !== 'text') {
        refinedSmallPts = refinePaperQuadSafe(smMat, detected.points, method);
      }
    }
  } finally {
    smMat.delete();
  }

  const fullW = fullGray.info.width;
  const fullH = fullGray.info.height;
  const graySrc = cv.matFromArray(fullH, fullW, cv.CV_8UC1, fullGray.data);

  let warpedGray: any = null;
  let uprightGray: any = null;

  try {
    let warped = false;
    if (refinedSmallPts) {
      const sx = fullW / smallRgb.info.width;
      const sy = fullH / smallRgb.info.height;
      const pts = refinedSmallPts.map((p) => ({ x: p.x * sx, y: p.y * sy }));
      const [a, b, c, d] = pts;
      const rawW = Math.max(distance(a, b), distance(d, c));
      const rawH = Math.max(distance(a, d), distance(b, c));
      const nativeShort = Math.min(rawW, rawH);

      if (nativeShort >= 120) {
        const landscape = rawW > rawH;
        const scale = Math.min(maxUpscaleFactor, maxDisplayWidth / nativeShort);
        const dstW = Math.max(2, Math.round(rawW * scale));
        const dstH = Math.max(2, Math.round(rawH * scale));

        const srcPts = cv.matFromArray(
          4,
          1,
          cv.CV_32FC2,
          pts.flatMap((p) => [p.x, p.y]),
        );
        const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
          0,
          0,
          dstW - 1,
          0,
          dstW - 1,
          dstH - 1,
          0,
          dstH - 1,
        ]);
        const matrix = cv.getPerspectiveTransform(srcPts, dstPts);
        warpedGray = new cv.Mat();
        try {
          cv.warpPerspective(
            graySrc,
            warpedGray,
            matrix,
            new cv.Size(dstW, dstH),
            cv.INTER_CUBIC,
            cv.BORDER_REPLICATE,
          );
        } finally {
          matrix.delete();
          dstPts.delete();
          srcPts.delete();
        }

        // Infer reading direction using the same left-aligned ink heuristic as document-image.ts.
        const px: Uint8Array = warpedGray.data;
        let first = 0;
        let last = 0;
        for (let i = 0; i < px.length; i += 2) {
          if (px[i] >= 150) continue;
          const pos = landscape
            ? Math.floor(i / dstW) / dstH
            : (i % dstW) / dstW;
          if (pos > 0.1 && pos < 0.3) first++;
          if (pos > 0.7 && pos < 0.9) last++;
        }
        const reverse = last > first * 1.5 && last > (px.length / 2) * 0.004;
        const turn = landscape
          ? first > last * 1.5
            ? 270
            : 90
          : reverse
            ? 180
            : 0;

        if (turn === 90) {
          uprightGray = new cv.Mat();
          cv.rotate(warpedGray, uprightGray, cv.ROTATE_90_CLOCKWISE);
        } else if (turn === 180) {
          uprightGray = new cv.Mat();
          cv.rotate(warpedGray, uprightGray, cv.ROTATE_180);
        } else if (turn === 270) {
          uprightGray = new cv.Mat();
          cv.rotate(warpedGray, uprightGray, cv.ROTATE_90_COUNTERCLOCKWISE);
        } else {
          uprightGray = warpedGray;
          warpedGray = null;
        }
        warped = true;
      }
    }

    if (!warped) {
      // Full-frame fallback: cap width to maxDisplayWidth without enlarging tiny images.
      if (fullW > maxDisplayWidth) {
        const scale = maxDisplayWidth / fullW;
        const dstW = maxDisplayWidth;
        const dstH = Math.max(2, Math.round(fullH * scale));
        uprightGray = new cv.Mat();
        cv.resize(
          graySrc,
          uprightGray,
          new cv.Size(dstW, dstH),
          0,
          0,
          cv.INTER_AREA,
        );
      } else {
        uprightGray = graySrc.clone();
      }
    }
  } finally {
    if (warpedGray) warpedGray.delete();
    graySrc.delete();
  }

  const rows: number = uprightGray.rows;
  const cols: number = uprightGray.cols;
  const ds = 4;
  const smallW = Math.max(8, Math.round(cols / ds));
  const smallH = Math.max(8, Math.round(rows / ds));
  const scaledKernel = Math.max(
    15,
    Math.min(Math.min(cols, rows) | 1, Math.round((bgKernelBase * cols) / 1080) | 1),
  );
  const kSmall = Math.max(3, Math.round(scaledKernel / ds) | 1);

  const small = new cv.Mat();
  const closed = new cv.Mat();
  const smoothSmall = new cv.Mat();
  const bg = new cv.Mat();
  const kernel = cv.getStructuringElement(
    cv.MORPH_ELLIPSE,
    new cv.Size(kSmall, kSmall),
  );
  const norm = new cv.Mat(rows, cols, cv.CV_8UC1);
  const claheOut = new cv.Mat();
  const blurred = new cv.Mat();
  const clahe = new cv.CLAHE(claheClipLimit, new cv.Size(8, 8));

  try {
    // 1. Background illumination normalization (1/4-scale morphological closing + smooth blur + divide).
    cv.resize(
      uprightGray,
      small,
      new cv.Size(smallW, smallH),
      0,
      0,
      cv.INTER_AREA,
    );
    cv.morphologyEx(small, closed, cv.MORPH_CLOSE, kernel);
    cv.GaussianBlur(closed, smoothSmall, new cv.Size(kSmall, kSmall), 0);
    cv.resize(smoothSmall, bg, new cv.Size(cols, rows), 0, 0, cv.INTER_CUBIC);

    // Median paper floor prevents large solid black logos from hollowing out.
    const bgData: Uint8Array = bg.data;
    const bgHist = new Uint32Array(256);
    for (let i = 0; i < bgData.length; i += 8) bgHist[bgData[i]]++;
    const sampleCount = Math.ceil(bgData.length / 8);
    let acc = 0;
    let p50 = 180;
    for (let v = 0; v < 256; v++) {
      acc += bgHist[v];
      if (acc >= sampleCount * 0.5) {
        p50 = v;
        break;
      }
    }
    const bgFloor = Math.max(60, Math.round(p50 * 0.65));

    const srcData: Uint8Array = uprightGray.data;
    const normData: Uint8Array = norm.data;
    for (let i = 0; i < srcData.length; i++) {
      const denom = bgData[i] < bgFloor ? bgFloor : bgData[i];
      const val = ((srcData[i] * 255) / denom + 0.5) | 0;
      normData[i] = val > 255 ? 255 : val;
    }

    // 2. Mild CLAHE (clip=1.6, 8x8) to pull up faded thermal ink lines.
    clahe.apply(norm, claheOut);

    // 3. In-place gentle levels stretch (1% black anchor, 3% white clip, white cap 242).
    const cData: Uint8Array = claheOut.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < cData.length; i++) hist[cData[i]]++;
    const total = cData.length;
    let low = 0;
    acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= total * 0.01) {
        low = v;
        break;
      }
    }
    let high = 255;
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += hist[v];
      if (acc >= total * 0.03) {
        high = v;
        break;
      }
    }
    if (high <= low + 10) {
      low = 0;
      high = 255;
    }
    if (high >= 244) high = 242;

    const lut = new Uint8Array(256);
    const span = high - low;
    for (let v = 0; v < 256; v++) {
      const mapped = Math.round(((v - low) * 255) / span);
      lut[v] = mapped > 255 ? 255 : mapped < 0 ? 0 : mapped;
    }
    for (let i = 0; i < cData.length; i++) cData[i] = lut[cData[i]];

    // 4. Fused 1-channel thresholded unsharp mask (5x5 GaussianBlur, sigma=1.1, threshold=6).
    cv.GaussianBlur(claheOut, blurred, new cv.Size(5, 5), 1.1, 1.1);
    const bData: Uint8Array = blurred.data;
    for (let i = 0; i < cData.length; i++) {
      const diff = cData[i] - bData[i];
      if (diff >= 6 || diff <= -6) {
        const v = cData[i] + diff;
        cData[i] = v > 255 ? 255 : v < 0 ? 0 : v;
      }
    }

    // 5. Encode WebP Q82, effort 2.
    const buffer = await sharp(Buffer.from(cData), {
      raw: { width: cols, height: rows, channels: 1 },
    })
      .webp({ quality: webpQuality, effort: webpEffort })
      .toBuffer();

    return {
      buffer,
      mimeType: 'image/webp',
      width: cols,
      height: rows,
    };
  } finally {
    clahe.delete();
    blurred.delete();
    claheOut.delete();
    norm.delete();
    kernel.delete();
    bg.delete();
    smoothSmall.delete();
    closed.delete();
    small.delete();
    uprightGray.delete();
  }
}
