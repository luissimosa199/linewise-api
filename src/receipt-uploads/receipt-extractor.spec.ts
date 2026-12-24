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
import { extractPdfReceipt, extractReceipt } from './receipt-extractor';
import {
  extractArgentineCuit,
  extractTabularPdfVoucher,
  inferFallbackCategory,
  isValidArgentineCuit,
  mergePageReceipts,
  normalizeCategory,
  normalizeReceipt,
  normalizeTaxId,
  receiptFormat,
  splitTranscriptIntoChunks,
} from './receipt-normalization';
import {
  canonicalDocumentToReceipt,
  receiptToCanonicalDocument,
} from '../schemas/canonical-document.schema';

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
      tax_id: null,
      category: 'Groceries',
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

  it('normalizes LLM expense categories and infers fallback categories for first-time vendors', () => {
    const ticketSchema = (
      receiptFormat.properties as {
        tickets: {
          items: { required: string[]; properties: Record<string, unknown> };
        };
      }
    ).tickets.items;
    expect(ticketSchema.required).toContain('category');
    expect(ticketSchema.properties).toHaveProperty('category');

    expect(normalizeCategory('Supermercado')).toBe('Groceries');
    expect(normalizeCategory('Combustible')).toBe('Fuel & Transport');
    expect(normalizeCategory('Farmacia')).toBe('Pharmacy & Health');
    expect(normalizeCategory('Custom GL 6100')).toBe('Custom GL 6100');
    expect(normalizeCategory('   ')).toBeNull();

    const inferred = normalizeReceipt(sampleModelOutput(), '');
    expect(inferred.tickets[0].category).toBe('Groceries');

    const explicitLlm = normalizeReceipt(
      {
        ...sampleModelOutput(),
        tickets: [
          {
            ...sampleModelOutput().tickets[0],
            supermarket: 'YPF Full',
            category: 'Nafta',
          },
        ],
      },
      '',
    );
    expect(explicitLlm.tickets[0].category).toBe('Fuel & Transport');

    expect(
      inferFallbackCategory({
        tickets: [
          {
            supermarket: 'Unknown Boutique',
            address: null,
            date: null,
            payment_method: null,
            total_amount: null,
          },
        ],
        items: [],
      }),
    ).toBeNull();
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

  it('extracts and normalizes Argentine CUITs and preserves tax_id across canonical round-trips', () => {
    const ticketSchema = (
      receiptFormat.properties as {
        tickets: {
          items: { required: string[]; properties: Record<string, unknown> };
        };
      }
    ).tickets.items;
    expect(ticketSchema.required).toContain('tax_id');
    expect(ticketSchema.properties).toHaveProperty('tax_id');

    expect(isValidArgentineCuit('30590360763')).toBe(true);
    expect(isValidArgentineCuit('30590360764')).toBe(false);
    expect(normalizeTaxId('CUIT: 30-59036076-3')).toBe('30590360763');
    expect(normalizeTaxId('12-3456789')).toBe('123456789');

    const discoText = [
      'DISCO MORON II',
      'CENCOSUD S.A.',
      'CUIT: 30590360763 - IIBB - CM: 902-30590360763',
      'DOM.COM. Intendente Garcia Silva 855',
      '11/12/2026 18:00:34',
      'TOTAL 79.600,57',
    ].join('\n');
    expect(extractArgentineCuit(discoText)).toBe('30590360763');
    expect(extractArgentineCuit('IIBB - CM: 902-30590360763')).toBeNull();

    const fromTranscript = normalizeReceipt(sampleModelOutput(), discoText);
    expect(fromTranscript.tickets[0].tax_id).toBe('30590360763');

    const fromModel = normalizeReceipt(
      {
        ...sampleModelOutput(),
        tickets: [
          {
            ...sampleModelOutput().tickets[0],
            tax_id: '30-59036076-3',
          },
        ],
      },
      '',
    );
    expect(fromModel.tickets[0].tax_id).toBe('30590360763');

    const canonical = receiptToCanonicalDocument(fromTranscript);
    expect(canonical.vendor.tax_id).toBe('30590360763');
    const roundTripped = canonicalDocumentToReceipt(canonical);
    expect(roundTripped.tickets[0].tax_id).toBe('30590360763');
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

  it('merges multi-page receipts and deduplicates aggregate discount summaries', () => {
    const merged = mergePageReceipts(
      [
        {
          tickets: [
            {
              supermarket: 'Galicia y Bs.',
              address: '25 De Mayo 741',
              date: '2026-12-10 09:06:00',
              payment_method: 'VISA ELECTRON ****6854',
              total_amount: '186800.83',
            },
          ],
          items: [],
          adjustments: [],
        },
        {
          tickets: [
            {
              supermarket: null,
              address: null,
              date: null,
              payment_method: null,
              total_amount: null,
            },
          ],
          items: [
            {
              name: 'ACEITE GIRASOL NATURA 1,5L',
              quantity: '2.000',
              price: '7464.00',
              total: '14928.00',
            },
          ],
          adjustments: [{ name: 'NATURA 20%', total: '-2987.09' }],
        },
        {
          tickets: [
            {
              supermarket: null,
              address: null,
              date: null,
              payment_method: null,
              total_amount: '17930.91',
            },
          ],
          items: [
            {
              name: 'AZUCAR 1 KG',
              quantity: '2.000',
              price: '1000.00',
              total: '2000.00',
            },
          ],
          adjustments: [
            { name: 'Costo de servicio', total: '3990.00' },
            { name: 'Ahorro', total: '-2987.09' },
          ],
        },
      ],
      {
        title: 'COTO CICSA',
        fullTranscript: 'COTO C.I.C.S.A.\nCUIT: 30-54808315-6',
      },
    );

    expect(merged.tickets[0]).toEqual({
      supermarket: 'COTO CICSA',
      address: '25 De Mayo 741',
      date: '2026-12-10 09:06:00',
      payment_method: 'VISA ELECTRON ****6854',
      total_amount: '17930.91',
      tax_id: '30548083156',
      category: 'Groceries',
    });
    expect(merged.items).toHaveLength(2);
    expect(merged.adjustments).toEqual([
      { name: 'NATURA 20%', total: '-2987.09' },
      { name: 'Costo de servicio', total: '3990.00' },
    ]);
  });

  it('extracts multi-page native-text PDFs without running vision OCR', async () => {
    const calls: ChatCompletionRequest[] = [];
    const mockProvider: InferenceProvider = {
      name: 'mock-local',
      baseUrl: 'http://127.0.0.1:8765/v1',
      async chatCompletion(
        request: ChatCompletionRequest,
      ): Promise<ChatCompletionResult> {
        calls.push(request);
        if (calls.length === 1) {
          return {
            content: JSON.stringify({
              tickets: [
                {
                  supermarket: 'COTO',
                  address: 'Av. Rivadavia 100',
                  date: '10/12/2026 09:06:00',
                  payment_method: 'VISA ELECTRON ****6854',
                  total_amount: '5.500,00',
                },
              ],
              items: [],
              adjustments: [],
            }),
            finishReason: 'stop',
            model: request.model,
            usage: {
              promptTokens: 100,
              completionTokens: 50,
              totalTokens: 150,
            },
            latencyMs: 300,
          };
        }
        if (calls.length === 2) {
          return {
            content: JSON.stringify({
              tickets: [
                {
                  supermarket: null,
                  address: null,
                  date: null,
                  payment_method: null,
                  total_amount: null,
                },
              ],
              items: [
                {
                  name: 'LECHE ENTERA',
                  quantity: '2',
                  price: '2.000,00',
                  total: '4.000,00',
                },
              ],
              adjustments: [{ name: '25% LACTEOS', total: '-1.000,00' }],
            }),
            finishReason: 'stop',
            model: request.model,
            usage: {
              promptTokens: 120,
              completionTokens: 60,
              totalTokens: 180,
            },
            latencyMs: 350,
          };
        }
        return {
          content: JSON.stringify({
            tickets: [
              {
                supermarket: null,
                address: null,
                date: null,
                payment_method: null,
                total_amount: '5.500,00',
              },
            ],
            items: [
              {
                name: 'ARROZ 1KG',
                quantity: '1',
                price: '2.500,00',
                total: '2.500,00',
              },
            ],
            adjustments: [{ name: 'Ahorro', total: '-1.000,00' }],
          }),
          finishReason: 'stop',
          model: request.model,
          usage: { promptTokens: 110, completionTokens: 55, totalTokens: 165 },
          latencyMs: 320,
        };
      },
    };

    const dummyJpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const result = await extractPdfReceipt(mockProvider, {
      pdf: {
        totalPages: 3,
        processedPages: 3,
        title: 'COTO CICSA',
        pages: [
          {
            pageNumber: 1,
            text: 'Voucher COTO Fecha de compra: 10/12/2026 09:06:00 Total abonado: $5.500,00',
            hasNativeText: true,
            jpeg: dummyJpeg,
          },
          {
            pageNumber: 2,
            text: 'LECHE ENTERA $2.000,00 2 2 4.000,00 $1.000,00 25% LACTEOS',
            hasNativeText: true,
            jpeg: dummyJpeg,
          },
          {
            pageNumber: 3,
            text: 'ARROZ 1KG $2.500,00 1 1 2.500,00 Ahorro $1.000,00 TOTAL $5.500,00',
            hasNativeText: true,
            jpeg: dummyJpeg,
          },
        ],
      },
      ocrModel: 'qwen-vision',
      structuringModel: 'qwen-text',
      mode: 'two-pass',
    });

    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.model === 'qwen-text')).toBe(true);
    expect(result.ocrModel).toBe('pdf-text');
    expect(result.receipt.page_count).toBe(3);
    expect(result.receipt.source_content_type).toBe('application/pdf');
    expect(result.receipt.items).toHaveLength(2);
    expect(result.receipt.adjustments).toEqual([
      { name: '25% LACTEOS', total: '-1000.00' },
    ]);
    expect(result.receipt.tickets[0].total_amount).toBe('5500.00');
    expect(result.receipt.math_reconciliation).toMatchObject({
      status: 'verified',
      computed_total: 5500,
      extracted_total: 5500,
      delta: 0,
    });
    expect(result.receipt.chunk_summary).toEqual({
      chunk_count: 3,
      boundary_duplicates_removed: 0,
      strategy: 'page_chunks',
    });
    expect(result.receipt.items[0].chunk_provenance).toEqual({
      chunk_indices: [2],
      page_numbers: [2],
    });
  });

  it('extracts and normalizes Argentine CUIL and CUIT/CUIL labels', () => {
    expect(
      extractArgentineCuit('EMISOR\nCUIL: 20-34567890-9\nTOTAL 100,00'),
    ).toBe('20345678909');
    expect(
      extractArgentineCuit('CUIT/CUIL Nro: 30-54808315-6\nTOTAL 500,00'),
    ).toBe('30548083156');
    expect(normalizeTaxId('CUIL 20-34567890-9')).toBe('20345678909');
    expect(normalizeTaxId('CUIT/CUIL: 30-54808315-6')).toBe('30548083156');
  });

  it('deduplicates overlapping chunk boundary items and annotates merged chunk provenance', () => {
    const chunk1 = normalizeReceipt(
      {
        tickets: [
          {
            supermarket: 'DISCO',
            address: 'Av. Santa Fe 1234',
            date: '2026-12-10 12:00:00',
            payment_method: null,
            total_amount: null,
          },
        ],
        items: [
          {
            name: 'LECHE ENTERA 1L',
            quantity: '1',
            price: '1500.00',
            total: '1500.00',
          },
          {
            name: 'PAN LACTAL',
            quantity: '1',
            price: '2200.00',
            total: '2200.00',
          },
          {
            name: 'YERBA MATE 1KG',
            quantity: '1',
            price: '3800.00',
            total: '3800.00',
          },
        ],
        adjustments: [],
      },
      '',
    );
    const chunk2 = normalizeReceipt(
      {
        tickets: [
          {
            supermarket: null,
            address: null,
            date: null,
            payment_method: 'Visa Débito',
            total_amount: '9500.00',
          },
        ],
        items: [
          // Repeated overlapping boundary items from chunk 1 tail
          {
            name: 'PAN LACTAL',
            quantity: '1',
            price: '2200.00',
            total: '2200.00',
          },
          {
            name: 'YERBA MATE 1KG',
            quantity: '1',
            price: '3800.00',
            total: '3800.00',
          },
          // New item on chunk 2
          {
            name: 'CAFE MOLIDO',
            quantity: '1',
            price: '2000.00',
            total: '2000.00',
          },
        ],
        adjustments: [],
      },
      '',
    );

    const merged = mergePageReceipts([chunk1, chunk2], {
      overlapping: true,
      pageNumbers: [1, 2],
      strategy: 'overlapping_transcript_chunks',
    });

    expect(merged.items.map((item) => item.name)).toEqual([
      'LECHE ENTERA 1L',
      'PAN LACTAL',
      'YERBA MATE 1KG',
      'CAFE MOLIDO',
    ]);
    expect(merged.chunk_summary).toEqual({
      chunk_count: 2,
      boundary_duplicates_removed: 2,
      strategy: 'overlapping_transcript_chunks',
    });
    expect(merged.items[0].chunk_provenance).toEqual({
      chunk_indices: [1],
      page_numbers: [1],
    });
    expect(merged.items[1].chunk_provenance).toEqual({
      chunk_indices: [1, 2],
      page_numbers: [1, 2],
      deduplicated: true,
    });
    expect(merged.items[3].chunk_provenance).toEqual({
      chunk_indices: [2],
      page_numbers: [2],
    });
  });

  it('chunks long OCR transcripts with overlap, deduplicates boundary rows, and flags math mismatches as needs_review', async () => {
    const longLines = [
      'COTO CICSA',
      ...Array.from(
        { length: 65 },
        (_, i) =>
          `PRODUCTO LARGO NUMERO ${String(i + 1).padStart(
            2,
            '0',
          )} 1x100,00 100,00`,
      ),
      'TOTAL 7500,00',
    ];
    const longTranscript = longLines.join('\n');
    const chunks = splitTranscriptIntoChunks(longTranscript, {
      maxCharsPerChunk: 3000,
      maxLinesPerChunk: 60,
      overlapLines: 4,
    });
    expect(chunks.length).toBeGreaterThan(1);

    let structuringCalls = 0;
    const mockProvider: InferenceProvider = {
      name: 'mock-chunked',
      baseUrl: 'http://127.0.0.1:8765/v1',
      async chatCompletion(
        request: ChatCompletionRequest,
      ): Promise<ChatCompletionResult> {
        if (!request.responseFormat) {
          return {
            content: longTranscript,
            finishReason: 'stop',
            model: request.model,
            usage: {
              promptTokens: 50,
              completionTokens: 100,
              totalTokens: 150,
            },
            latencyMs: 100,
          };
        }
        structuringCalls++;
        if (structuringCalls === 1) {
          return {
            content: JSON.stringify({
              tickets: [
                {
                  supermarket: 'COTO',
                  address: null,
                  date: '2026-12-10 10:00:00',
                  payment_method: null,
                  total_amount: null,
                },
              ],
              items: [
                {
                  name: 'ITEM A',
                  quantity: '1',
                  price: '1000.00',
                  total: '1000.00',
                },
                {
                  name: 'OVERLAP ITEM',
                  quantity: '1',
                  price: '2000.00',
                  total: '2000.00',
                },
              ],
              adjustments: [],
            }),
            finishReason: 'stop',
            model: request.model,
            usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
            latencyMs: 120,
          };
        }
        return {
          content: JSON.stringify({
            tickets: [
              {
                supermarket: null,
                address: null,
                date: null,
                payment_method: null,
                total_amount: '7500.00', // Intentional mismatch vs 4500.00 after dedup
              },
            ],
            items: [
              {
                name: 'OVERLAP ITEM',
                quantity: '1',
                price: '2000.00',
                total: '2000.00',
              },
              {
                name: 'ITEM B',
                quantity: '1',
                price: '1500.00',
                total: '1500.00',
              },
            ],
            adjustments: [],
          }),
          finishReason: 'stop',
          model: request.model,
          usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
          latencyMs: 120,
        };
      },
    };

    const dummyJpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const result = await extractReceipt(mockProvider, {
      mediaType: 'image/jpeg',
      body: dummyJpeg,
      skipPrepare: true,
      ocrModel: 'qwen-vision',
      structuringModel: 'qwen-text',
      mode: 'two-pass',
    });

    expect(structuringCalls).toBe(chunks.length);
    expect(result.receipt.items.map((item) => item.name)).toEqual([
      'ITEM A',
      'OVERLAP ITEM',
      'ITEM B',
    ]);
    expect(result.receipt.chunk_summary).toEqual({
      chunk_count: chunks.length,
      boundary_duplicates_removed: 1,
      strategy: 'overlapping_transcript_chunks',
    });
    expect(result.mathReconciliation).toMatchObject({
      status: 'mismatch',
      computed_total: 4500,
      extracted_total: 7500,
      delta: 3000,
    });
    expect(result.mathReconciliation.flags).toEqual(
      expect.arrayContaining(['GRAND_TOTAL_MISMATCH', 'POSSIBLE_MISSING_ITEM']),
    );
    expect(result.reviewStatus).toBe('needs_review');
    expect(result.receipt.review_status).toBe('needs_review');
  });

  it('extracts pipe-separated TOTAL lines and overrides generic Other category for known supermarkets', () => {
    const merged = mergePageReceipts(
      [
        {
          tickets: [
            {
              supermarket: 'COTO CICSA',
              address: null,
              date: '2026-12-10 09:06:00',
              payment_method: null,
              total_amount: null,
              category: 'Other',
            },
          ],
          items: [
            {
              name: 'ACEITE',
              quantity: '1.000',
              price: '1000.00',
              total: '1000.00',
            },
          ],
          adjustments: [],
        },
      ],
      {
        title: 'COTO CICSA',
        fullTranscript: 'Subtotal | $1.000,00\nTOTAL | $1.000,00',
      },
    );

    expect(merged.tickets[0].total_amount).toBe('1000.00');
    expect(merged.tickets[0].category).toBe('Groceries');
  });

  it('deterministically parses and verifies multi-page tabular delivery voucher PDFs without calling the LLM', async () => {
    const pages = [
      {
        pageNumber: 1,
        text: [
          'Voucher',
          '-Documento no valido como factura-',
          'ENVÍO A DOMICILIO | N° DE PEDIDO: 123456',
          'Datos del cliente | Total abonado: $17.072,11',
          'Total facturado: $17.072,11',
          'Domicilio:',
          'Av. Siempre Viva 742 | Total ajuste a cobrar*: $0,00',
          'Fecha de compra: 10/12/2026 09:06:00',
          '****6854 | VISA ELECTRON',
        ].join('\n'),
      },
      {
        pageNumber: 2,
        text: [
          'Detalle de la compra',
          'DESCRIPCIÓN | P. UNITARIO | SUBTOTAL | DESCUENTO',
          'AJI MOLIDO DOS',
          'ANCLAS SOB 50 | $760,80',
          '$1.902,00 | 1 | 1 | 1.902,00 | $1.141,20',
          'GRM | 3 *40% CLASES',
          '(11420)',
          'ACEITE GIRASOL',
          'NATURA BOT 1,5 | $2.987,09',
          '$7.464,00 | 2 | 2 | 14.928,00 | $11.940,91',
          'LTR | 2 *NATURA 20%',
          '(14076)',
        ].join('\n'),
      },
      {
        pageNumber: 3,
        text: [
          'Subtotal | $16.830,00',
          'Ahorro | $3.747,89',
          'Costo de servicio | $3.990,00',
          'TOTAL | $17.072,11',
        ].join('\n'),
      },
    ];

    const parsed = extractTabularPdfVoucher(pages, { title: 'COTO CICSA' });
    expect(parsed).not.toBeNull();
    expect(parsed!.tickets[0]).toMatchObject({
      supermarket: 'COTO CICSA',
      address: 'Av. Siempre Viva 742',
      date: '2026-12-10 09:06:00',
      payment_method: 'VISA ELECTRON ****6854',
      total_amount: '17072.11',
      category: 'Groceries',
    });
    expect(parsed!.items).toEqual([
      {
        name: 'AJI MOLIDO DOS ANCLAS SOB 50 GRM',
        quantity: '1.000',
        price: '1902.00',
        total: '1902.00',
        chunk_provenance: { chunk_indices: [2], page_numbers: [2] },
      },
      {
        name: 'ACEITE GIRASOL NATURA BOT 1,5 LTR',
        quantity: '2.000',
        price: '7464.00',
        total: '14928.00',
        chunk_provenance: { chunk_indices: [2], page_numbers: [2] },
      },
    ]);
    expect(parsed!.adjustments).toEqual([
      {
        name: '3 *40% CLASES - AJI MOLIDO DOS ANCLAS SOB 50 GRM',
        total: '-760.80',
      },
      {
        name: '2 *NATURA 20% - ACEITE GIRASOL NATURA BOT 1,5 LTR',
        total: '-2987.09',
      },
      { name: 'Costo de servicio', total: '3990.00' },
    ]);

    // Rejects deterministic parse if the printed total does not reconcile.
    const brokenPages = pages.map((page) =>
      page.pageNumber === 3
        ? { ...page, text: page.text.replace('$17.072,11', '$99.999,00') }
        : page,
    );
    expect(
      extractTabularPdfVoucher(brokenPages, { title: 'COTO CICSA' }),
    ).toBeNull();

    // Fast-path inside extractPdfReceipt skips LLM calls when tabular voucher reconciles.
    let llmCalls = 0;
    const mockProvider: InferenceProvider = {
      name: 'mock-unused',
      baseUrl: 'http://127.0.0.1:8765/v1',
      async chatCompletion(): Promise<ChatCompletionResult> {
        llmCalls++;
        throw new Error('LLM should not be called for verified tabular PDF');
      },
    };
    const dummyJpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const result = await extractPdfReceipt(mockProvider, {
      pdf: {
        totalPages: 3,
        processedPages: 3,
        title: 'COTO CICSA',
        pages: pages.map((p) => ({
          ...p,
          hasNativeText: true,
          jpeg: dummyJpeg,
        })),
      },
      ocrModel: 'qwen-vision',
      structuringModel: 'qwen-text',
    });

    expect(llmCalls).toBe(0);
    expect(result.structuringModel).toBe('tabular-pdf-parser');
    expect(result.reviewStatus).toBe('verified');
    expect(result.mathReconciliation.status).toBe('verified');
    expect(result.receipt.tickets[0].total_amount).toBe('17072.11');
  });
});
