import sharp from 'sharp';
import { prepareImage } from './document-image';
import {
  createInferenceProviderFromEnv,
  InferenceAuthorizationError,
  normalizeInferenceBaseUrl,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type InferenceProvider,
} from './inference-provider';
import { extractReceipt } from './receipt-extractor';
import { normalizeReceipt } from './receipt-normalization';

function sampleModelOutput() {
  return {
    tickets: [
      {
        supermarket: 'Disco local',
        address: null,
        date: '2026-03-01',
        payment_method: null,
        total_amount: '1',
      },
    ],
    items: [
      { name: 'Model item', quantity: '1,0', price: null, total: '1,005' },
    ],
    adjustments: [],
  };
}

function makePdf(objects: string[]) {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += i + 1 + ' 0 obj\n' + object + '\nendobj\n';
  }
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (offsets.length + 1) + '\n0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  }
  return Buffer.from(
    pdf +
      'trailer\n<< /Size ' +
      (offsets.length + 1) +
      ' /Root 1 0 R >>\nstartxref\n' +
      xref +
      '\n%%EOF\n',
  );
}

describe('receipt normalization', () => {
  it('normalizes decimal strings and validates dates', () => {
    const receipt = normalizeReceipt(sampleModelOutput(), '31/02/2026 16:30');
    expect(receipt.tickets[0].date).toBe('2026-03-01 00:00:00');
    expect(receipt.items[0]).toEqual({
      name: 'Model item',
      quantity: '1.000',
      price: '1.00',
      total: '1.00',
    });
    expect(() =>
      normalizeReceipt({ tickets: [], items: [], adjustments: [] }, ''),
    ).toThrow(/one receipt/);
  });

  it('uses printed items and signed discounts when the amounts reconcile', () => {
    const text = [
      'DISCO',
      'DOM.COM.: Av. Demo 123',
      '29/11/2026 10:30',
      'CANT. DESCRIPCION IMPORTE',
      '2 LECHE ENTERA 2.500,00',
      'DESCUENTO CLUB -200,00',
      'TOTAL $ 2.300,00',
      'VISA DÉBITO $ 2.300,00',
      '****1234 Cts: 1',
    ].join('\n');
    const receipt = normalizeReceipt(sampleModelOutput(), text);
    expect(receipt.tickets[0]).toEqual({
      supermarket: 'DISCO',
      address: 'Av. Demo 123',
      date: '2026-11-29 10:30:00',
      payment_method: 'Visa Débito 1234 Cts:01',
      total_amount: '2300.00',
    });
    expect(receipt.items).toEqual([
      {
        name: 'LECHE ENTERA',
        quantity: '2.000',
        price: '1250.00',
        total: '2500.00',
      },
    ]);
    expect(receipt.adjustments).toEqual([
      { name: 'DESCUENTO CLUB', total: '-200.00' },
    ]);
    expect(
      normalizeReceipt(
        sampleModelOutput(),
        text.replace('TOTAL $ 2.300,00', 'TOTAL $ 2.100,00'),
      ).items[0].name,
    ).toBe('Model item');
  });

  it('reads a printed total on the following line', () => {
    const text = 'TOTAL DESCUENTOS\n-1.610,00\n\nTOTAL\n15.358,60';
    expect(
      normalizeReceipt(sampleModelOutput(), text).tickets[0].total_amount,
    ).toBe('15358.60');
  });

  it('reconciles a percentage discount once when the receipt repeats its summary', () => {
    const text = [
      'PAN',
      '1x1.000,00 / 1234 1.000,00',
      '35% CUISINE -350,00',
      'SUBTOTAL SIN DESCUENTOS 1.000,00',
      'DESCUENTOS',
      '35% CUISINE -350,00',
      'TOTAL DESCUENTOS -350,00',
      'TOTAL 650,00',
    ].join('\n');
    const parsed = normalizeReceipt(sampleModelOutput(), text);
    expect(parsed.items[0].total).toBe('1000.00');
    expect(parsed.adjustments).toEqual([
      { name: '35% CUISINE', total: '-350.00' },
    ]);
  });

  it('reads wrapped amounts and a single-unit price only when rows reconcile', () => {
    const text = [
      'MANZANA',
      '0,500x400,00 / 1234',
      '200,00',
      'AGUA',
      '1x100,00 / 4567',
      '35% CUISINE',
      '-35,00',
      'SUBTOTAL SIN DESCUENTOS 300,00',
      'TOTAL 265,00',
    ].join('\n');
    const parsed = normalizeReceipt(sampleModelOutput(), text);
    expect(parsed.items.map((row) => row.total)).toEqual(['200.00', '100.00']);
    expect(parsed.adjustments[0].total).toBe('-35.00');
    expect(
      normalizeReceipt(
        sampleModelOutput(),
        text.replace('TOTAL 265,00', 'TOTAL 250,00'),
      ).items[0].name,
    ).toBe('Model item');
  });

  it('reconciles weighted items and repeated units with missing right-hand totals', () => {
    const text = [
      'DOM. COM. Intendente Garcia Silva 855',
      'Suprema de pollo (10,50)',
      '1,576x8.999,00 / 46614',
      'PICADA PREMIUM (10,50)',
      '0,592x23.439,00 / 48716',
      'PICADA PREMIUM (10,50)',
      '0,463x23.439,00 / 48716',
      'Leche en polvo',
      '1x13.600,00 / 12345',
      'Copos de maiz',
      '1x3.600,00 / 23456',
      '35% Cereales -1.260,00',
      'Cafe',
      '2x16.500,00 / 34567',
      '25% LA MORENITA -8.250,00',
      'SUBTOTAL SIN DESCUENTOS 89.110,57',
      'TOTAL 79.600,57',
    ].join('\n');
    const parsed = normalizeReceipt(sampleModelOutput(), text);
    expect(parsed.tickets[0].address).toBe('Intendente Garcia Silva 855');
    expect(parsed.items.map((row) => row.total)).toEqual([
      '14182.42',
      '13875.89',
      '10852.26',
      '13600.00',
      '3600.00',
      '33000.00',
    ]);
    expect(parsed.items[5].quantity).toBe('2.000');
    expect(
      normalizeReceipt(
        sampleModelOutput(),
        text.replace('79.600,57', '79.600,58'),
      ).items[0].name,
    ).toBe('Model item');
  });

  it('excludes tax disclosures and replaces the aggregate only with verified discounts', () => {
    const output = {
      ...sampleModelOutput(),
      adjustments: [
        { name: 'DESCUENTOS', total: '-9.510,00' },
        { name: 'IVA Contenido', total: '10.759,28' },
        { name: 'OTROS IMPUESTOS NACIONALES INDIRECTOS', total: '0,00' },
      ],
    };
    const text =
      '35% Cereales -1.260,00\n25% LA MORENITA -8.250,00\nSUBTOTAL SIN DESCUENTOS 89.110,57\nTOTAL DESCUENTOS -9.510,00';
    expect(normalizeReceipt(output, text).adjustments).toEqual([
      { name: '35% Cereales', total: '-1260.00' },
      { name: '25% LA MORENITA', total: '-8250.00' },
    ]);
    expect(
      normalizeReceipt(output, text.replace('8.250', '8.200')).adjustments,
    ).toEqual([{ name: 'DESCUENTOS', total: '-9510.00' }]);
  });

  it('recovers weighted line items without folding product codes into the price', () => {
    const receipt = normalizeReceipt(
      sampleModelOutput(),
      'MANZANA (1,25)\n1,250 x 800,00 / 1234 1.000,00\nTOTAL 1.000,00',
    );
    expect(receipt.items).toEqual([
      {
        name: 'MANZANA',
        quantity: '1.250',
        price: '800.00',
        total: '1000.00',
      },
    ]);
  });
});

describe('document image preparation', () => {
  it('rectifies a tilted trapezoid and keeps the entire paper in the processed JPEG', async () => {
    const input = await sharp(
      Buffer.from(`<svg width="800" height="1200">
      <rect width="800" height="1200" fill="black"/>
      <polygon points="200,100 520,130 660,1000 120,1030" fill="white"/>
      <rect x="270" y="260" width="190" height="35" fill="black"/>
    </svg>`),
    )
      .png()
      .toBuffer();
    const jpeg = Buffer.from(await prepareImage('image/png', input), 'base64');
    const { data, info } = await sharp(jpeg)
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.width).toBeGreaterThan(510);
    expect(info.width).toBeLessThan(560);
    expect(info.height).toBeGreaterThan(900);
    expect(info.height).toBeLessThan(960);
    for (const y of [0.05, 0.95]) {
      for (const x of [0.05, 0.95]) {
        expect(
          data[
            Math.floor(y * info.height) * info.width +
              Math.floor(x * info.width)
          ],
        ).toBeGreaterThan(220);
      }
    }
  });

  it('ignores background highlights outside the paper on a phone JPEG', async () => {
    const input = await sharp(
      Buffer.from(`<svg width="1200" height="900">
        <rect width="1200" height="900" fill="#101010"/>
        <rect x="100" y="110" width="100" height="40" fill="#888"/>
        <rect x="500" y="790" width="5" height="5" fill="white"/>
        <rect x="25" y="300" width="1150" height="250" fill="#eee"/>
        <rect x="70" y="480" width="900" height="20" fill="#666"/>
      </svg>`),
    )
      .jpeg({ quality: 80 })
      .toBuffer();
    const prepared = Buffer.from(
      await prepareImage('image/jpeg', input),
      'base64',
    );
    const { info, data } = await sharp(prepared)
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.height / info.width).toBeCloseTo(4.6, 1);
    const middle = Math.floor(info.height / 2) * info.width;
    expect(data[middle + Math.round(info.width * 0.24)]).toBeLessThan(150);
    expect(data[middle + Math.round(info.width * 0.76)]).toBeGreaterThan(200);
  });

  it('orients a sideways strip from either direction and keeps ambiguous photos intact', async () => {
    const photo = sharp({
      create: { width: 900, height: 600, channels: 3, background: 'black' },
    }).composite([
      {
        input: Buffer.from(
          '<svg width="800" height="200"><rect width="800" height="200" fill="white"/><rect x="40" y="145" width="680" height="15" fill="gray"/></svg>',
        ),
      },
    ]);
    const original = await photo.png().toBuffer();
    const reversed = await sharp(original).rotate(180).png().toBuffer();
    const prepared = await prepareImage('image/png', original);
    expect(await prepareImage('image/png', reversed)).toBe(prepared);
    const { width, height } = await sharp(
      Buffer.from(prepared, 'base64'),
    ).metadata();
    expect(height).toBeGreaterThan(3 * width);
    const blank = await sharp({
      create: { width: 900, height: 600, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    const fallback = await prepareImage('image/png', blank);
    expect(
      await sharp(Buffer.from(fallback, 'base64')).metadata(),
    ).toMatchObject({
      width: 900,
      height: 600,
    });
  });

  it('converts an EXIF-rotated image and rejects a mismatched content type', async () => {
    const jpeg = await sharp({
      create: { width: 10, height: 20, channels: 3, background: '#f00' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const rotated = await prepareImage('image/jpeg', jpeg, 1);
    const { width, height } = await sharp(
      Buffer.from(rotated, 'base64'),
    ).metadata();
    expect(width).toBe(20);
    expect(height).toBe(10);
    await expect(prepareImage('image/png', jpeg, 1)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('renders the selected PDF page and rejects out-of-range pages', async () => {
    const pdf = makePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 50] /Contents 5 0 R >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50 100] /Contents 5 0 R >>',
      '<< /Length 6 >>\nstream\nq\nQ\n \nendstream',
    ]);
    const image = await prepareImage('application/pdf', pdf, 2);
    const { width, height } = await sharp(
      Buffer.from(image, 'base64'),
    ).metadata();
    expect([width, height]).toEqual([175, 350]);
    await expect(prepareImage('application/pdf', pdf, 3)).rejects.toMatchObject(
      { status: 422 },
    );
  });

  it('crops the large scan when a PDF page also contains a tiny watermark', async () => {
    const image =
      '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 8 >>\nstream\nff0000>\nendstream';
    const drawing =
      'q 60 0 0 80 20 10 cm /Scan Do Q\nq 5 0 0 5 0 0 cm /Mark Do Q\n';
    const pdf = makePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 100] /Resources << /XObject << /Scan 4 0 R /Mark 5 0 R >> >> /Contents 6 0 R >>',
      image,
      image,
      '<< /Length ' + drawing.length + ' >>\nstream\n' + drawing + 'endstream',
    ]);
    const jpeg = Buffer.from(
      await prepareImage('application/pdf', pdf, 1),
      'base64',
    );
    const { width, height } = await sharp(jpeg).metadata();
    const { channels } = await sharp(jpeg).stats();
    expect([width, height]).toEqual([210, 280]);
    expect(channels[0].mean).toBeGreaterThan(240);
    expect(channels[1].mean).toBeLessThan(15);
    expect(channels[2].mean).toBeLessThan(15);
  });
});

describe('inference provider configuration and receipt extractor', () => {
  it('accepts loopback HTTP and remote HTTPS base URLs and rejects remote HTTP', () => {
    expect(normalizeInferenceBaseUrl('http://127.0.0.1:8765').toString()).toBe(
      'http://127.0.0.1:8765/v1',
    );
    expect(
      normalizeInferenceBaseUrl('https://openrouter.ai/api/v1/').toString(),
    ).toBe('https://openrouter.ai/api/v1');
    expect(
      normalizeInferenceBaseUrl('https://ai-gateway.vercel.sh/v1').toString(),
    ).toBe('https://ai-gateway.vercel.sh/v1');
    expect(() =>
      normalizeInferenceBaseUrl('http://openrouter.ai/api/v1'),
    ).toThrow(/HTTPS/);
  });

  it('validates provider keys from env for local and cloud origins', async () => {
    expect(() =>
      createInferenceProviderFromEnv({
        RECEIPT_INFERENCE_BASE_URL: 'http://127.0.0.1:8765/v1',
        RECEIPT_INFERENCE_API_KEY: 'too-short',
      }),
    ).toThrow(InferenceAuthorizationError);

    const cloud = createInferenceProviderFromEnv({
      RECEIPT_INFERENCE_BASE_URL: 'https://openrouter.ai/api/v1',
      RECEIPT_INFERENCE_API_KEY: 'sk-or-v1-example-key',
      RECEIPT_INFERENCE_OCR_MODEL: 'google/gemini-2.5-flash',
      RECEIPT_INFERENCE_MODE: 'single-pass',
    });
    expect(cloud.provider.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(cloud.ocrModel).toBe('google/gemini-2.5-flash');
    expect(cloud.structuringModel).toBe('google/gemini-2.5-flash');
    expect(cloud.mode).toBe('single-pass');
    await cloud.provider.close();
  });

  it('runs two-pass extraction and aggregates token usage and latency', async () => {
    const calls: ChatCompletionRequest[] = [];
    const mockProvider: InferenceProvider = {
      name: 'mock-openai',
      baseUrl: 'http://127.0.0.1:8765/v1',
      async chatCompletion(
        request: ChatCompletionRequest,
      ): Promise<ChatCompletionResult> {
        calls.push(request);
        if (calls.length === 1) {
          return {
            content: 'DISCO\nPAN\n1x1.000,00 / 1234 1.000,00\nTOTAL 1.000,00',
            finishReason: 'stop',
            model: request.model,
            usage: {
              promptTokens: 500,
              completionTokens: 60,
              totalTokens: 560,
            },
            latencyMs: 1200,
          };
        }
        return {
          content: JSON.stringify(sampleModelOutput()),
          finishReason: 'stop',
          model: request.model,
          usage: { promptTokens: 200, completionTokens: 90, totalTokens: 290 },
          latencyMs: 800,
        };
      },
    };

    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();

    const result = await extractReceipt(mockProvider, {
      mediaType: 'image/jpeg',
      body: jpeg,
      ocrModel: 'qwen-vision',
      structuringModel: 'qwen-text',
      mode: 'two-pass',
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].model).toBe('qwen-vision');
    expect(calls[1].model).toBe('qwen-text');
    expect(calls[1].responseFormat?.type).toBe('json_schema');
    expect(result.receipt.tickets[0].supermarket).toBe('DISCO');
    expect(result.receipt.tickets[0].total_amount).toBe('1000.00');
    expect(result.usage).toEqual({
      promptTokens: 700,
      completionTokens: 150,
      totalTokens: 850,
    });
    expect(result.latencyMs).toBe(2000);
  });

  it('supports single-pass vision-to-json extraction', async () => {
    const calls: ChatCompletionRequest[] = [];
    const mockProvider: InferenceProvider = {
      name: 'mock-cloud',
      baseUrl: 'https://openrouter.ai/api/v1',
      async chatCompletion(
        request: ChatCompletionRequest,
      ): Promise<ChatCompletionResult> {
        calls.push(request);
        return {
          content: JSON.stringify({
            tickets: [
              {
                supermarket: 'COTO',
                address: 'Av. Santa Fe 1000',
                date: '2026-12-10 14:20',
                payment_method: 'Visa Débito 4321',
                total_amount: '4.500,00',
              },
            ],
            items: [
              {
                name: 'YERBA',
                quantity: '1',
                price: '4.500,00',
                total: '4.500,00',
              },
            ],
            adjustments: [],
          }),
          finishReason: 'stop',
          model: request.model,
          usage: { promptTokens: 400, completionTokens: 100, totalTokens: 500 },
          latencyMs: 950,
        };
      },
    };

    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();

    const result = await extractReceipt(mockProvider, {
      mediaType: 'image/jpeg',
      body: jpeg,
      ocrModel: 'google/gemini-2.5-flash',
      mode: 'single-pass',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].responseFormat?.type).toBe('json_schema');
    expect(result.mode).toBe('single-pass');
    expect(result.receipt.tickets[0].supermarket).toBe('COTO');
    expect(result.receipt.tickets[0].total_amount).toBe('4500.00');
    expect(result.receipt.items[0].total).toBe('4500.00');
  });
});
