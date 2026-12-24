import {
  extractPdfDocument,
  prepareImage,
  type ExtractedPdfDocument,
} from './document-image';
import type {
  ChatCompletionUsage,
  InferenceProvider,
} from './inference-provider';
import {
  buildChunkedReceiptPrompt,
  buildMultiPageReceiptPrompt,
  buildReceiptFormat,
  buildReceiptPrompt,
  extractTabularPdfVoucher,
  mergePageReceipts,
  normalizeReceipt,
  receiptOcrPrompt,
  splitTranscriptIntoChunks,
  type Receipt,
} from './receipt-normalization';
import {
  reconcileReceiptMath,
  type MathReconciliationReport,
} from './math-reconciler';
import {
  receiptToCanonicalDocument,
  validateCanonicalDocument,
  type CanonicalDocument,
  type SchemaValidationError,
} from '../schemas/canonical-document.schema';
import { validatePayloadAgainstJsonSchema } from '../schemas/schemas.service';

export type ExtractionMode = 'two-pass' | 'single-pass';

export type ActiveCustomSchema = {
  id?: string;
  version?: number;
  name?: string;
  json_schema: Record<string, unknown>;
};

export type ExtractReceiptInput = {
  mediaType: string;
  body: Buffer;
  page?: number;
  ocrModel: string;
  structuringModel?: string;
  mode?: ExtractionMode;
  skipPrepare?: boolean;
  customSchema?: ActiveCustomSchema | null;
};

export type ReceiptExtractionResult = {
  receipt: Receipt;
  canonical: CanonicalDocument;
  validationErrors: SchemaValidationError[];
  mathReconciliation: MathReconciliationReport;
  reviewStatus: 'verified' | 'needs_review';
  transcript: string;
  ocrModel: string;
  structuringModel: string;
  mode: ExtractionMode;
  provider: string;
  usage: ChatCompletionUsage;
  latencyMs: number;
};

function parseStructuredJson(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(unfenced);
}

export type ExtractPdfReceiptInput = {
  pdf: ExtractedPdfDocument;
  ocrModel: string;
  structuringModel?: string;
  mode?: ExtractionMode;
  customSchema?: ActiveCustomSchema | null;
};

const singleShotMaxPages = 2;
const singleShotMaxChars = 2500;

function zeroUsage(): ChatCompletionUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function addUsage(
  a: ChatCompletionUsage,
  b: ChatCompletionUsage,
): ChatCompletionUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function finalizeNormalizedReceipt(
  receipt: Receipt,
  customSchema?: ActiveCustomSchema | null,
  transcript?: string,
): {
  receipt: Receipt;
  canonical: CanonicalDocument;
  validationErrors: SchemaValidationError[];
  mathReconciliation: MathReconciliationReport;
  reviewStatus: 'verified' | 'needs_review';
} {
  const canonical = receiptToCanonicalDocument(receipt, {
    customFields: receipt.custom_fields,
  });

  const validationErrors: SchemaValidationError[] = [];
  const canonicalCheck = validateCanonicalDocument(canonical);
  if (!canonicalCheck.valid) {
    validationErrors.push(...canonicalCheck.errors);
  }

  if (customSchema) {
    const customPayload = receipt.custom_fields ?? {};
    const customCheck = validatePayloadAgainstJsonSchema(
      customSchema.json_schema,
      customPayload,
    );
    if (!customCheck.valid) {
      validationErrors.push(
        ...customCheck.errors.map((err) => ({
          ...err,
          path:
            err.path === '$' ? 'custom_fields' : `custom_fields.${err.path}`,
        })),
      );
    }
    if (customSchema.id) receipt.schema_id = customSchema.id;
    if (customSchema.version !== undefined) {
      receipt.schema_version = customSchema.version;
    }
  }

  receipt.canonical = canonical;
  const mathReconciliation = reconcileReceiptMath(receipt, {
    transcript: transcript ?? null,
    currency: canonical.document.currency,
  });
  receipt.math_reconciliation = mathReconciliation;

  const reviewStatus: 'verified' | 'needs_review' =
    validationErrors.length > 0 || mathReconciliation.status === 'mismatch'
      ? 'needs_review'
      : 'verified';

  if (validationErrors.length > 0) {
    receipt.validation_errors = validationErrors;
  }
  if (reviewStatus === 'needs_review') {
    receipt.review_status = 'needs_review';
  }

  return {
    receipt,
    canonical,
    validationErrors,
    mathReconciliation,
    reviewStatus,
  };
}

function finalizeExtraction(
  rawOutput: unknown,
  transcript: string,
  customSchema?: ActiveCustomSchema | null,
): {
  receipt: Receipt;
  canonical: CanonicalDocument;
  validationErrors: SchemaValidationError[];
  mathReconciliation: MathReconciliationReport;
  reviewStatus: 'verified' | 'needs_review';
} {
  const receipt = normalizeReceipt(rawOutput, transcript);
  return finalizeNormalizedReceipt(receipt, customSchema, transcript);
}

export async function extractPdfReceipt(
  provider: InferenceProvider,
  input: ExtractPdfReceiptInput,
): Promise<ReceiptExtractionResult> {
  const mode: ExtractionMode = input.mode ?? 'two-pass';
  const structuringModel = input.structuringModel ?? input.ocrModel;
  const schemaFormat = buildReceiptFormat(input.customSchema?.json_schema);
  const { pdf } = input;
  const titlePrefix = pdf.title ? `Document title: ${pdf.title}\n\n` : '';
  const ocrPrompt = input.ocrModel.startsWith('glm-ocr')
    ? 'Text Recognition:'
    : receiptOcrPrompt;

  // Single-page PDF fast path.
  if (pdf.pages.length === 1) {
    const [onlyPage] = pdf.pages;
    if (!onlyPage.hasNativeText) {
      const result = await extractReceipt(provider, {
        mediaType: 'image/jpeg',
        body: onlyPage.jpeg,
        skipPrepare: true,
        ocrModel: input.ocrModel,
        structuringModel: input.structuringModel,
        mode,
        customSchema: input.customSchema,
      });
      result.receipt.page_count = pdf.processedPages;
      result.receipt.source_content_type = 'application/pdf';
      return result;
    }

    const systemPrompt = buildReceiptPrompt(input.customSchema);
    const structured = await provider.chatCompletion({
      model: structuringModel,
      temperature: 0,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `${titlePrefix}${onlyPage.text}` },
      ],
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'receipt_extraction',
          strict: !input.customSchema,
          schema: schemaFormat,
        },
      },
    });
    if (!structured.content.trim() || structured.finishReason === 'length') {
      throw new Error('The model returned an incomplete structured receipt.');
    }
    const finalized = finalizeExtraction(
      parseStructuredJson(structured.content),
      onlyPage.text,
      input.customSchema,
    );
    finalized.receipt.page_count = pdf.processedPages;
    finalized.receipt.source_content_type = 'application/pdf';
    return {
      ...finalized,
      transcript: onlyPage.text,
      ocrModel: 'pdf-text',
      structuringModel: structured.model,
      mode,
      provider: provider.name,
      usage: structured.usage,
      latencyMs: structured.latencyMs,
    };
  }

  let totalUsage = zeroUsage();
  let totalLatencyMs = 0;
  let usedOcrModel = 'pdf-text';
  let usedStructuringModel = structuringModel;

  // Short multi-page native-text PDFs (<= 2 pages, <= 2500 chars) can be structured in one call.
  const allNative = pdf.pages.every((page) => page.hasNativeText);

  // Deterministic fast-path for native-text tabular vouchers/invoices whose line items,
  // per-item discounts, fees, and printed total reconcile to the cent.
  if (allNative && !input.customSchema) {
    const tabular = extractTabularPdfVoucher(
      pdf.pages.map((page) => ({
        pageNumber: page.pageNumber,
        text: page.text,
      })),
      { title: pdf.title },
    );
    if (tabular) {
      const combinedTranscript = pdf.pages
        .map(
          (page) =>
            `--- PAGE ${page.pageNumber} OF ${pdf.processedPages} ---\n${page.text}`,
        )
        .join('\n\n');
      const finalized = finalizeNormalizedReceipt(
        tabular,
        null,
        combinedTranscript,
      );
      if (finalized.mathReconciliation.status === 'verified') {
        finalized.receipt.page_count = pdf.processedPages;
        finalized.receipt.source_content_type = 'application/pdf';
        return {
          ...finalized,
          transcript: combinedTranscript,
          ocrModel: 'pdf-text',
          structuringModel: 'tabular-pdf-parser',
          mode,
          provider: provider.name,
          usage: zeroUsage(),
          latencyMs: 0,
        };
      }
    }
  }
  const combinedNativeChars = pdf.pages.reduce(
    (sum, page) => sum + page.text.length,
    0,
  );
  if (
    allNative &&
    pdf.pages.length <= singleShotMaxPages &&
    combinedNativeChars <= singleShotMaxChars
  ) {
    const combinedTranscript = pdf.pages
      .map(
        (page) =>
          `--- PAGE ${page.pageNumber} OF ${pdf.processedPages} ---\n${page.text}`,
      )
      .join('\n\n');
    const structured = await provider.chatCompletion({
      model: structuringModel,
      temperature: 0,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: buildReceiptPrompt(input.customSchema) },
        { role: 'user', content: `${titlePrefix}${combinedTranscript}` },
      ],
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'receipt_extraction',
          strict: !input.customSchema,
          schema: schemaFormat,
        },
      },
    });
    if (!structured.content.trim() || structured.finishReason === 'length') {
      throw new Error('The model returned an incomplete structured receipt.');
    }
    const normalized = normalizeReceipt(
      parseStructuredJson(structured.content),
      '',
    );
    const merged = mergePageReceipts([normalized], {
      title: pdf.title,
      fullTranscript: combinedTranscript,
      strategy: 'single_pass',
    });
    const finalized = finalizeNormalizedReceipt(
      merged,
      input.customSchema,
      combinedTranscript,
    );
    finalized.receipt.page_count = pdf.processedPages;
    finalized.receipt.source_content_type = 'application/pdf';
    return {
      ...finalized,
      transcript: combinedTranscript,
      ocrModel: 'pdf-text',
      structuringModel: structured.model,
      mode,
      provider: provider.name,
      usage: structured.usage,
      latencyMs: structured.latencyMs,
    };
  }

  // Page-by-page hybrid extraction + deterministic merge so large multi-page PDFs
  // never exceed model context or output token limits.
  const pageReceipts: Receipt[] = [];
  const extractedPageNumbers: number[] = [];
  const pageTranscripts: string[] = [];

  for (const page of pdf.pages) {
    const pagePrompt = buildMultiPageReceiptPrompt(
      page.pageNumber,
      pdf.processedPages,
      input.customSchema,
    );

    if (page.hasNativeText) {
      const pageText = page.text.trim();
      if (!pageText) continue;
      pageTranscripts.push(
        `--- PAGE ${page.pageNumber} OF ${pdf.processedPages} ---\n${pageText}`,
      );
      const structured = await provider.chatCompletion({
        model: structuringModel,
        temperature: 0,
        maxTokens: 4096,
        messages: [
          { role: 'system', content: pagePrompt },
          { role: 'user', content: `${titlePrefix}${pageText}` },
        ],
        responseFormat: {
          type: 'json_schema',
          json_schema: {
            name: 'receipt_extraction',
            strict: !input.customSchema,
            schema: schemaFormat,
          },
        },
      });
      totalUsage = addUsage(totalUsage, structured.usage);
      totalLatencyMs += structured.latencyMs;
      usedStructuringModel = structured.model;
      if (!structured.content.trim() || structured.finishReason === 'length') {
        throw new Error(
          `The model returned an incomplete structured receipt on page ${page.pageNumber}.`,
        );
      }
      pageReceipts.push(
        normalizeReceipt(parseStructuredJson(structured.content), ''),
      );
      extractedPageNumbers.push(page.pageNumber);
      continue;
    }

    const imageDataUrl = `data:image/jpeg;base64,${page.jpeg.toString(
      'base64',
    )}`;

    if (mode === 'single-pass') {
      const reply = await provider.chatCompletion({
        model: input.ocrModel,
        temperature: 0,
        maxTokens: 4096,
        messages: [
          { role: 'system', content: pagePrompt },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `${titlePrefix}Extract all receipt fields, items, and discounts printed on page ${page.pageNumber} of ${pdf.processedPages} into the JSON schema.`,
              },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
        responseFormat: {
          type: 'json_schema',
          json_schema: {
            name: 'receipt_extraction',
            strict: !input.customSchema,
            schema: schemaFormat,
          },
        },
      });
      totalUsage = addUsage(totalUsage, reply.usage);
      totalLatencyMs += reply.latencyMs;
      usedOcrModel = reply.model;
      usedStructuringModel = reply.model;
      if (!reply.content.trim() || reply.finishReason === 'length') {
        throw new Error(
          `The model returned an incomplete result on page ${page.pageNumber}.`,
        );
      }
      pageReceipts.push(
        normalizeReceipt(parseStructuredJson(reply.content), ''),
      );
      extractedPageNumbers.push(page.pageNumber);
      continue;
    }

    const ocr = await provider.chatCompletion({
      model: input.ocrModel,
      temperature: 0,
      maxTokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: ocrPrompt },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    });
    totalUsage = addUsage(totalUsage, ocr.usage);
    totalLatencyMs += ocr.latencyMs;
    usedOcrModel = ocr.model;
    const pageTranscript = ocr.content.trim();
    if (!pageTranscript || ocr.finishReason === 'length') {
      throw new Error(
        `The model returned an incomplete OCR transcription on page ${page.pageNumber}.`,
      );
    }
    pageTranscripts.push(
      `--- PAGE ${page.pageNumber} OF ${pdf.processedPages} ---\n${pageTranscript}`,
    );

    const structured = await provider.chatCompletion({
      model: structuringModel,
      temperature: 0,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: pagePrompt },
        { role: 'user', content: `${titlePrefix}${pageTranscript}` },
      ],
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'receipt_extraction',
          strict: !input.customSchema,
          schema: schemaFormat,
        },
      },
    });
    totalUsage = addUsage(totalUsage, structured.usage);
    totalLatencyMs += structured.latencyMs;
    usedStructuringModel = structured.model;
    if (!structured.content.trim() || structured.finishReason === 'length') {
      throw new Error(
        `The model returned an incomplete structured receipt on page ${page.pageNumber}.`,
      );
    }
    pageReceipts.push(
      normalizeReceipt(parseStructuredJson(structured.content), ''),
    );
    extractedPageNumbers.push(page.pageNumber);
  }

  const fullTranscript = pageTranscripts.join('\n\n');
  const merged = mergePageReceipts(pageReceipts, {
    title: pdf.title,
    fullTranscript,
    pageNumbers: extractedPageNumbers,
    strategy: 'page_chunks',
  });
  const finalized = finalizeNormalizedReceipt(
    merged,
    input.customSchema,
    fullTranscript,
  );
  finalized.receipt.page_count = pdf.processedPages;
  finalized.receipt.source_content_type = 'application/pdf';

  return {
    ...finalized,
    transcript: fullTranscript,
    ocrModel: usedOcrModel,
    structuringModel: usedStructuringModel,
    mode,
    provider: provider.name,
    usage: totalUsage,
    latencyMs: totalLatencyMs,
  };
}

export async function extractReceipt(
  provider: InferenceProvider,
  input: ExtractReceiptInput,
): Promise<ReceiptExtractionResult> {
  if (
    input.mediaType === 'application/pdf' &&
    !input.skipPrepare &&
    input.page === undefined
  ) {
    const pdf = await extractPdfDocument(input.body);
    return extractPdfReceipt(provider, {
      pdf,
      ocrModel: input.ocrModel,
      structuringModel: input.structuringModel,
      mode: input.mode,
      customSchema: input.customSchema,
    });
  }

  const mode: ExtractionMode = input.mode ?? 'two-pass';
  const structuringModel = input.structuringModel ?? input.ocrModel;
  const base64Image = input.skipPrepare
    ? input.body.toString('base64')
    : await prepareImage(input.mediaType, input.body, input.page ?? 1);
  const imageDataUrl = `data:image/jpeg;base64,${base64Image}`;
  const systemPrompt = buildReceiptPrompt(input.customSchema);
  const schemaFormat = buildReceiptFormat(input.customSchema?.json_schema);

  if (mode === 'single-pass') {
    const reply = await provider.chatCompletion({
      model: input.ocrModel,
      temperature: 0,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Extract all receipt fields, items, and discounts from this Spanish receipt image into the JSON schema.',
            },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'receipt_extraction',
          strict: !input.customSchema,
          schema: schemaFormat,
        },
      },
    });
    if (!reply.content.trim() || reply.finishReason === 'length') {
      throw new Error('The model returned an incomplete or invalid result.');
    }
    const finalized = finalizeExtraction(
      parseStructuredJson(reply.content),
      '',
      input.customSchema,
    );
    return {
      ...finalized,
      transcript: '',
      ocrModel: reply.model,
      structuringModel: reply.model,
      mode,
      provider: provider.name,
      usage: reply.usage,
      latencyMs: reply.latencyMs,
    };
  }

  const ocrPrompt = input.ocrModel.startsWith('glm-ocr')
    ? 'Text Recognition:'
    : receiptOcrPrompt;

  const ocr = await provider.chatCompletion({
    model: input.ocrModel,
    temperature: 0,
    maxTokens: 4096,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: ocrPrompt },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
  });

  const transcript = ocr.content.trim();
  if (!transcript || ocr.finishReason === 'length') {
    throw new Error('The model returned an incomplete OCR transcription.');
  }

  const transcriptChunks = splitTranscriptIntoChunks(transcript, {
    maxCharsPerChunk: 3000,
    maxLinesPerChunk: 60,
    overlapLines: 4,
  });

  if (transcriptChunks.length > 1) {
    const chunkReceipts: Receipt[] = [];
    let chunkUsage = ocr.usage;
    let chunkLatencyMs = ocr.latencyMs;
    let usedStructuringModel = structuringModel;

    for (let i = 0; i < transcriptChunks.length; i++) {
      const chunkPrompt = buildChunkedReceiptPrompt(
        i + 1,
        transcriptChunks.length,
        input.customSchema,
      );
      const chunkReply = await provider.chatCompletion({
        model: structuringModel,
        temperature: 0,
        maxTokens: 4096,
        messages: [
          { role: 'system', content: chunkPrompt },
          { role: 'user', content: transcriptChunks[i] },
        ],
        responseFormat: {
          type: 'json_schema',
          json_schema: {
            name: 'receipt_extraction',
            strict: !input.customSchema,
            schema: schemaFormat,
          },
        },
      });
      chunkUsage = addUsage(chunkUsage, chunkReply.usage);
      chunkLatencyMs += chunkReply.latencyMs;
      usedStructuringModel = chunkReply.model;
      if (!chunkReply.content.trim() || chunkReply.finishReason === 'length') {
        throw new Error(
          `The model returned an incomplete structured receipt on chunk ${
            i + 1
          }.`,
        );
      }
      chunkReceipts.push(
        normalizeReceipt(parseStructuredJson(chunkReply.content), ''),
      );
    }

    const merged = mergePageReceipts(chunkReceipts, {
      fullTranscript: transcript,
      overlapping: true,
      strategy: 'overlapping_transcript_chunks',
    });
    const finalized = finalizeNormalizedReceipt(
      merged,
      input.customSchema,
      transcript,
    );

    return {
      ...finalized,
      transcript,
      ocrModel: ocr.model,
      structuringModel: usedStructuringModel,
      mode,
      provider: provider.name,
      usage: chunkUsage,
      latencyMs: chunkLatencyMs,
    };
  }

  const structured = await provider.chatCompletion({
    model: structuringModel,
    temperature: 0,
    maxTokens: 4096,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: transcript },
    ],
    responseFormat: {
      type: 'json_schema',
      json_schema: {
        name: 'receipt_extraction',
        strict: !input.customSchema,
        schema: schemaFormat,
      },
    },
  });

  if (!structured.content.trim() || structured.finishReason === 'length') {
    throw new Error('The model returned an incomplete structured receipt.');
  }

  const finalized = finalizeExtraction(
    parseStructuredJson(structured.content),
    transcript,
    input.customSchema,
  );

  return {
    ...finalized,
    transcript,
    ocrModel: ocr.model,
    structuringModel: structured.model,
    mode,
    provider: provider.name,
    usage: {
      promptTokens: ocr.usage.promptTokens + structured.usage.promptTokens,
      completionTokens:
        ocr.usage.completionTokens + structured.usage.completionTokens,
      totalTokens: ocr.usage.totalTokens + structured.usage.totalTokens,
    },
    latencyMs: ocr.latencyMs + structured.latencyMs,
  };
}
