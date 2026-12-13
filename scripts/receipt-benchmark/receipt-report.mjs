import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { findPaper, warp, annotateBoundary } from '../../src/receipt-uploads/receipt-geometry.mjs';
import sharp from 'sharp';
import { Decimal } from 'decimal.js';
import openCV from '@techstark/opencv-js';
import { createWorker } from 'tesseract.js';
import osd from '@tesseract.js-data/osd';

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const localInferenceRoot = resolve(repoRoot, '..', 'local-inference');

const distProviderPath = join(
  repoRoot,
  'dist',
  'receipt-uploads',
  'inference-provider.js',
);
const distExtractorPath = join(
  repoRoot,
  'dist',
  'receipt-uploads',
  'receipt-extractor.js',
);
if (!existsSync(distProviderPath) || !existsSync(distExtractorPath)) {
  throw Error('Run `npm run build` before running the receipt benchmark report.');
}

const {
  createInferenceProviderFromEnv,
  isLoopbackBaseUrl,
  normalizeInferenceBaseUrl,
  InferenceBusyError,
} = require(distProviderPath);
const { extractReceipt } = require(distExtractorPath);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: {
      type: 'string',
      default: join(repoRoot, 'results', 'receipt-report.html'),
    },
    'min-confidence': { type: 'string', default: '0.8' },
    'base-url': { type: 'string' },
    'ocr-model': { type: 'string' },
    'structuring-model': { type: 'string' },
    mode: { type: 'string' },
    help: { type: 'boolean' },
  },
});

if (values.help) {
  console.log(
    [
      'node scripts/receipt-benchmark/receipt-report.mjs [image or directory ...]',
      '  [--output results/receipt-report.html]',
      '  [--min-confidence 0.8]',
      '  [--base-url http://127.0.0.1:8765/v1 | https://openrouter.ai/api/v1 | https://ai-gateway.vercel.sh/v1]',
      '  [--ocr-model qwen-vision]',
      '  [--structuring-model qwen-vision]',
      '  [--mode two-pass|single-pass]',
    ].join('\n'),
  );
  process.exit(0);
}

const confidenceFloor = Number(values['min-confidence']);
if (!Number.isFinite(confidenceFloor) || confidenceFloor < 0) {
  throw Error('Use a nonnegative confidence threshold.');
}

const output = resolve(values.output);
const cv = await openCV;
const files = new Set();
for (const path of positionals.length
  ? positionals
  : [join(repoRoot, '..', 'samples')]) {
  if ((await stat(path)).isDirectory()) {
    for (const f of (await readdir(path)).sort()) {
      if (/\.(jpe?g|png|webp)$/i.test(f)) files.add(resolve(path, f));
    }
  } else files.add(resolve(path));
}
if (!files.size) throw Error('No input images found.');
if (files.has(output) || extname(output).toLowerCase() !== '.html') {
  throw Error('Choose an HTML output file.');
}

for (const envPath of [
  join(repoRoot, '.env.local'),
  join(repoRoot, '.env'),
  join(localInferenceRoot, '.env.local'),
]) {
  if (existsSync(envPath)) process.loadEnvFile(envPath);
}

const runtimeEnv = {
  ...process.env,
  ...(values['base-url']
    ? { RECEIPT_INFERENCE_BASE_URL: values['base-url'] }
    : {}),
  ...(values['ocr-model']
    ? { RECEIPT_INFERENCE_OCR_MODEL: values['ocr-model'] }
    : {}),
  ...(values['structuring-model']
    ? { RECEIPT_INFERENCE_STRUCTURING_MODEL: values['structuring-model'] }
    : {}),
  ...(values.mode ? { RECEIPT_INFERENCE_MODE: values.mode } : {}),
  RECEIPT_INFERENCE_API_KEY:
    process.env.RECEIPT_INFERENCE_API_KEY || process.env.INFERENCE_API_KEY,
};

const inferenceConfig = createInferenceProviderFromEnv(runtimeEnv);
const baseUrl = normalizeInferenceBaseUrl(inferenceConfig.provider.baseUrl);
const isLocal = isLoopbackBaseUrl(baseUrl);
const localHeaders = {
  Authorization: 'Bearer ' + runtimeEnv.RECEIPT_INFERENCE_API_KEY,
};

const started = [];
let modelLabel = `${inferenceConfig.provider.name} | ${inferenceConfig.ocrModel}${
  inferenceConfig.structuringModel !== inferenceConfig.ocrModel
    ? ` -> ${inferenceConfig.structuringModel}`
    : ''
} (${inferenceConfig.mode})`;
let worker;

async function ensureService(url, requestHeaders, executable, args, cwd) {
  async function probe() {
    try {
      const response = await fetch(url, {
        headers: requestHeaders,
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      const data = await response.json();
      if (!response.ok) {
        const msg =
          typeof data?.error === 'string'
            ? data.error
            : data?.error?.message || 'HTTP ' + response.status;
        throw Error(msg);
      }
      return data;
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return null;
      throw error;
    }
  }
  const existing = await probe();
  if (existing) return existing;
  const child = spawn(executable, args, {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
  });
  started.push(child);
  let launchError;
  child.on('error', (error) => {
    launchError = error;
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    await delay(500);
    if (launchError) throw launchError;
    const ready = await probe();
    if (ready) return ready;
    if (child.exitCode !== null) {
      throw Error(executable + ' exited during startup.');
    }
  }
  throw Error('Timed out starting ' + executable);
}

const fromMat = (m) =>
  sharp(Buffer.from(m.data), {
    raw: { width: m.cols, height: m.rows, channels: 3 },
  });

async function thumbnail(buffer) {
  return (
    await sharp(buffer)
      .resize({
        width: 1050,
        height: 1500,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 82 })
      .toBuffer()
  ).toString('base64');
}

async function detectDirection(rectified) {
  const { data, info } = await sharp(rectified)
    .resize({
      width: 2400,
      height: 2400,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const gray = cv.matFromArray(info.height, info.width, cv.CV_8UC1, data);
  const ink = new cv.Mat(),
    labels = new cv.Mat(),
    stats = new cv.Mat(),
    centers = new cv.Mat();
  try {
    cv.adaptiveThreshold(
      gray,
      ink,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY_INV,
      41,
      10,
    );
    const count = cv.connectedComponentsWithStats(
      ink,
      labels,
      stats,
      centers,
      8,
      cv.CV_32S,
    );
    const keep = new Uint8Array(count);
    for (let i = 1; i < count; i++) {
      const [, , w, h, area] = stats.data32S.subarray(i * 5, i * 5 + 5);
      if (
        Math.min(w, h) >= 2 &&
        Math.max(w, h) <= 90 &&
        area >= 8 &&
        Math.max(w / h, h / w) < 10
      )
        keep[i] = 1;
    }
    const rows = new Float64Array(info.height),
      cols = new Float64Array(info.width);
    const componentIds = labels.data32S;
    for (let i = 0; i < data.length; i++) {
      const dark = keep[componentIds[i]];
      data[i] = dark ? 0 : 255;
      if (dark) {
        rows[Math.floor(i / info.width)]++;
        cols[i % info.width]++;
      }
    }
    function bands(v) {
      let delta = 0,
        power = 0;
      for (let i = 4; i < v.length; i++) {
        delta += (v[i] - v[i - 4]) ** 2;
        power += v[i] ** 2;
      }
      return delta / Math.max(1, power);
    }
    const ratio = bands(rows) / Math.max(0.0001, bands(cols));
    const axis =
      ratio > 1.7 ? 'horizontal' : ratio < 1 / 1.7 ? 'vertical' : 'uncertain';
    const preview = await sharp(data, {
      raw: { width: info.width, height: info.height, channels: 1 },
    })
      .png()
      .toBuffer();
    const { data: osdData } = await worker.detect(preview);
    const degrees = osdData.orientation_degrees;
    const confidence = osdData.orientation_confidence;
    const turn = Number.isInteger(degrees) ? (360 - degrees) % 360 : 0;
    const compatible =
      axis === 'uncertain' ||
      (axis === 'horizontal' ? turn === 0 || turn === 180 : turn === 90 || turn === 270);
    const accepted =
      Number.isFinite(confidence) && confidence >= confidenceFloor && compatible;
    return {
      preview,
      turn: accepted ? turn : 0,
      confidence,
      axis,
      accepted,
    };
  } finally {
    gray.delete();
    ink.delete();
    labels.delete();
    stats.delete();
    centers.delete();
  }
}

async function prepare(file) {
  const stages = [];
  const add = async (label, detail, buffer) =>
    stages.push({ label, detail, image: await thumbnail(buffer) });
  const original = await readFile(file);
  await add('Camera image', 'Raw input file as stored on disk.', original);
  const { data, info } = await sharp(original)
    .autoOrient()
    .resize({
      width: 3200,
      height: 3200,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: '#fff' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const image = cv.matFromArray(info.height, info.width, cv.CV_8UC3, data);
  try {
    const upright = await fromMat(image).png().toBuffer();
    await add(
      'Metadata orientation',
      'Applied camera metadata and limited the longest edge to 3,200 pixels.',
      upright,
    );
    const { points, method } = findPaper(image);
    const overlay = annotateBoundary(image, points);
    try {
      await add(
        'Paper boundary',
        method === 'text'
          ? 'Paper edges unclear. Orange bounds the clustered printed content.'
          : method === 'guided'
            ? 'Orange follows four paper edges found by searching outward from the print.'
            : points
              ? 'Orange marks the selected four corners.'
              : 'No supported outline. Kept the full frame.',
        await fromMat(overlay).png().toBuffer(),
      );
    } finally {
      overlay.delete();
    }
    const rect = points ? warp(image, points) : image.clone();
    let rectified;
    try {
      rectified = await fromMat(rect).png().toBuffer();
    } finally {
      rect.delete();
    }
    await add(
      'Perspective correction',
      method === 'text'
        ? 'Cropped the printed region. Perspective remains approximate.'
        : points
          ? 'Mapped the four corners to a rectangle with bilinear interpolation.'
          : 'Full frame passed through.',
      rectified,
    );
    const { preview: orientationMask, ...orientation } =
      await detectDirection(rectified);
    await add(
      'Orientation evidence',
      'Local thresholding retained character-sized components. These are the pixels sent to Tesseract OSD.',
      orientationMask,
    );
    const { turn, confidence, axis, accepted } = orientation;
    const oriented = await sharp(rectified).rotate(turn).png().toBuffer();
    const decision = accepted
      ? 'Applied ' + turn + ' degrees clockwise.'
      : 'Uncertain orientation. Kept the current view.';
    await add(
      'Reading direction',
      decision +
        ' Text axis: ' +
        axis +
        '. OSD margin ' +
        (confidence?.toFixed(2) ?? 'unavailable') +
        ' (threshold ' +
        confidenceFloor +
        ').',
      oriented,
    );
    const rgb = await sharp(oriented)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height } = rgb.info;
    const gray = await sharp(oriented).greyscale().raw().toBuffer();
    const tile = Math.max(16, Math.round(Math.min(width, height) / 12));
    const cols = Math.ceil(width / tile),
      rows = Math.ceil(height / tile);
    const paper = Buffer.alloc(cols * rows);
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const hist = new Uint32Array(256);
        let count = 0;
        for (let j = y * tile; j < Math.min(height, (y + 1) * tile); j += 2)
          for (let i = x * tile; i < Math.min(width, (x + 1) * tile); i += 2) {
            hist[gray[j * width + i]]++;
            count++;
          }
        let sum = 0,
          k = 0;
        while (k < 255 && (sum += hist[k]) < count * 0.85) k++;
        paper[y * cols + x] = k;
      }
    const map = await sharp(paper, {
      raw: { width: cols, height: rows, channels: 1 },
    })
      .resize(width, height, { fit: 'fill', kernel: 'linear' })
      .greyscale()
      .raw()
      .toBuffer();
    await add(
      'Estimated paper brightness',
      '85th percentile of local brightness in ' +
        tile +
        ' px tiles, interpolated across the page.',
      await sharp(map, { raw: { width, height, channels: 1 } })
        .png()
        .toBuffer(),
    );
    for (let i = 0; i < map.length; i++) {
      const gain = Math.min(2.4, 249 / Math.max(1, map[i]));
      for (let c = 0; c < 3; c++) {
        const k = i * 3 + c;
        rgb.data[k] = Math.max(
          0,
          Math.min(255, Math.round(249 + (rgb.data[k] * gain - 249) * 1.4)),
        );
      }
    }
    const jpeg = await sharp(rgb.data, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 92 })
      .toBuffer();
    await add(
      'Enhanced OCR input',
      'Local light correction, gain capped at 2.4, followed by a 1.4x contrast stretch around the paper value.',
      jpeg,
    );
    return { stages, jpeg, orientation };
  } finally {
    image.delete();
  }
}

const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );

function checkAmounts(receipt) {
  const rows = [...receipt.items, ...receipt.adjustments];
  const missing = rows.filter((row) => row.total === null).length;
  if (missing)
    return (
      missing +
      ' of ' +
      rows.length +
      ' item or adjustment amounts are missing. The sum cannot be checked.'
    );
  if (!receipt.items.length || !receipt.tickets[0].total_amount)
    return 'The receipt has too little information to check the total.';
  const sum = rows.reduce((a, row) => a.plus(row.total), new Decimal(0));
  const total = receipt.tickets[0].total_amount;
  return sum.eq(total)
    ? 'Item amounts plus adjustments match the receipt total of ' + total + '.'
    : 'Item amounts plus adjustments sum to ' +
        sum.toFixed(2) +
        '. The receipt total is ' +
        total +
        '.';
}

function formatMetrics(result) {
  const secs = ((result.latencyMs ?? 0) / 1000).toFixed(1);
  const u = result.usage ?? {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  return `${secs}s | tokens: ${u.promptTokens} in / ${u.completionTokens} out (${u.totalTokens} total)`;
}

function render(records) {
  const complete = records.filter((r) => r.result).length;
  const sections = records
    .map((r, i) => {
      const details = r.result
        ? '<p>' +
          escape(checkAmounts(r.result.receipt)) +
          ' | ' +
          escape(formatMetrics(r.result)) +
          '</p><div class="texts"><section><h3>OCR transcript</h3><pre>' +
          escape(r.result.transcript || '(single-pass mode: no separate OCR transcript)') +
          '</pre></section><section><h3>Parsed receipt</h3><pre>' +
          escape(JSON.stringify(r.result.receipt, null, 2)) +
          '</pre></section></div>'
        : '<p>' + escape(r.error ?? 'Waiting for inference') + '</p>';
      const stages = (r.stages ?? [])
        .map(
          (s) =>
            '<figure><figcaption><strong>' +
            escape(s.label) +
            '</strong>' +
            escape(s.detail) +
            '</figcaption><button class="zoom" aria-label="Enlarge ' +
            escape(s.label) +
            '"><img loading="lazy" alt="' +
            escape(s.label) +
            '" src="data:image/jpeg;base64,' +
            s.image +
            '"></button></figure>',
        )
        .join('');
      return (
        '<article id="photo-' +
        i +
        '"><h2>' +
        escape(r.name) +
        '</h2><div class="stages">' +
        stages +
        '</div>' +
        details +
        '</article>'
      );
    })
    .join('');
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt pipeline report</title><style>*{box-sizing:border-box}body{font:16px/1.5 system-ui;margin:0;background:#f6f4ee;color:#192b29}main{max-width:1500px;margin:auto;padding:clamp(12px,3vw,48px)}h1{font:clamp(32px,6vw,64px)/1.1 Georgia,serif;margin:0}nav a{display:inline-block;margin:3px 10px 3px 0;color:#155951}article{border-top:2px solid #54756e;margin-top:32px}.stages{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px}figure{margin:0;background:white;display:flex;flex-direction:column}figcaption{font-size:13px;padding:10px;flex:1}strong{display:block;font-size:15px}img{display:block;object-fit:contain;background:#e3e5df;width:100%;height:270px}.texts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,350px),1fr));gap:20px}pre{background:white;padding:16px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:65vh;overflow:auto}.zoom{padding:0;border:0;cursor:zoom-in}dialog{max-width:96vw;max-height:95vh;padding:12px}dialog img{width:auto;height:auto;max-width:100%;max-height:82vh}dialog::backdrop{background:#152220bc}button:focus-visible,a:focus-visible{outline:3px solid teal}</style><main><h1>Receipt pipeline</h1><p>' +
    complete +
    ' of ' +
    files.size +
    ' parsed | ' +
    escape(modelLabel) +
    ' | orientation threshold ' +
    confidenceFloor +
    '</p><nav>' +
    records
      .map((r, i) => '<a href="#photo-' + i + '">' + escape(r.name) + '</a>')
      .join('') +
    '</nav>' +
    sections +
    '</main><dialog><form method="dialog"><button autofocus>Close</button></form><img alt="Enlarged stage"></dialog><script>const box=document.querySelector("dialog");document.addEventListener("click",e=>{const b=e.target.closest(".zoom");if(b){const p=b.querySelector("img");Object.assign(box.querySelector("img"),{src:p.src,alt:p.alt});box.showModal()}})</script></html>'
  );
}

const cacheDir = join(repoRoot, 'results', 'inference-cache');
const records = [];

async function saveReport() {
  const temp = output + '.' + process.pid + '.tmp';
  await writeFile(temp, render(records));
  await rename(temp, output);
}

function markFailed(record, error) {
  record.error = String(error.message ?? error);
  console.error(record.name, record.error);
  process.exitCode = 1;
}

try {
  let cacheModelId = `${inferenceConfig.provider.baseUrl}|${inferenceConfig.ocrModel}|${inferenceConfig.structuringModel}|${inferenceConfig.mode}`;
  if (isLocal && existsSync(join(localInferenceRoot, 'inference-server.mts'))) {
    await ensureService(
      'http://127.0.0.1:11434/api/version',
      {},
      'ollama',
      ['serve'],
      localInferenceRoot,
    );
    const catalog = await ensureService(
      inferenceConfig.provider.baseUrl + '/models',
      localHeaders,
      process.execPath,
      ['inference-server.mts'],
      localInferenceRoot,
    );
    const localModel = catalog.data?.find(
      (m) => m.id === inferenceConfig.ocrModel && m.available,
    );
    if (!localModel) {
      throw Error(
        `Install the ${inferenceConfig.ocrModel} model from local-inference/inference-models.json with ollama pull.`,
      );
    }
    cacheModelId += '|' + localModel.tag;
    modelLabel = `${inferenceConfig.provider.name} | ${localModel.tag} (${inferenceConfig.mode})`;
  }

  worker = await createWorker('osd', 0, {
    legacyCore: true,
    legacyLang: true,
    langPath: osd.langPath,
    cacheMethod: 'none',
  });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(dirname(output), { recursive: true });
  const parserVersion = await Promise.all(
    [
      'src/receipt-uploads/receipt-extractor.ts',
      'src/receipt-uploads/receipt-normalization.ts',
      'src/receipt-uploads/document-image.ts',
    ].map((f) => readFile(join(repoRoot, f))),
  );

  for (const file of files) {
    const record = { name: basename(file) };
    records.push(record);
    try {
      const { stages, jpeg, orientation } = await prepare(file);
      record.stages = stages;
      console.log(record.name, JSON.stringify(orientation), stages[2].detail);
      const hash = createHash('sha256').update(jpeg).update(cacheModelId);
      parserVersion.forEach((buf) => hash.update(buf));
      record.cache = join(cacheDir, hash.digest('hex') + '.json');
      if (existsSync(record.cache)) {
        record.result = JSON.parse(await readFile(record.cache, 'utf8'));
      } else {
        record.jpeg = jpeg;
      }
    } catch (error) {
      markFailed(record, error);
    }
  }

  await saveReport();
  for (const record of records) {
    if (!record.jpeg) continue;
    try {
      const deadline = Date.now() + 3_700_000;
      for (;;) {
        try {
          record.result = await extractReceipt(inferenceConfig.provider, {
            mediaType: 'image/jpeg',
            body: record.jpeg,
            ocrModel: inferenceConfig.ocrModel,
            structuringModel: inferenceConfig.structuringModel,
            mode: inferenceConfig.mode,
            skipPrepare: true,
          });
          break;
        } catch (error) {
          if (
            !(error instanceof InferenceBusyError) ||
            Date.now() + error.retryAfterMs > deadline
          ) {
            throw error;
          }
          await delay(error.retryAfterMs);
        }
      }
      const temp = record.cache + '.' + process.pid + '.tmp';
      await writeFile(temp, JSON.stringify(record.result));
      await rename(temp, record.cache);
      console.log(
        record.name,
        'parsed',
        record.result.receipt.tickets[0].total_amount,
        formatMetrics(record.result),
      );
    } catch (error) {
      markFailed(record, error);
    }
    delete record.jpeg;
    await saveReport();
  }
} finally {
  await inferenceConfig.provider.close();
  await worker?.terminate();
  for (const child of started.reverse()) child.kill();
}
console.log(output);
