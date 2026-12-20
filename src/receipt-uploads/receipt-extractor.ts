import { prepareImage } from './document-image';
import type {
  ChatCompletionUsage,
  InferenceProvider,
} from './inference-provider';
import {
  buildReceiptFormat,
  buildReceiptPrompt,
  normalizeReceipt,
  receiptOcrPrompt,
  type Receipt,
} from './receipt-normalization';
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

function finalizeExtraction(
  rawOutput: unknown,
  transcript: string,
  customSchema?: ActiveCustomSchema | null,
): {
  receipt: Receipt;
  canonical: CanonicalDocument;
  validationErrors: SchemaValidationError[];
  reviewStatus: 'verified' | 'needs_review';
} {
  const receipt = normalizeReceipt(rawOutput, transcript);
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

  const reviewStatus: 'verified' | 'needs_review' =
    validationErrors.length > 0 ? 'needs_review' : 'verified';

  receipt.canonical = canonical;
  if (validationErrors.length > 0) {
    receipt.validation_errors = validationErrors;
    receipt.review_status = 'needs_review';
  }

  return { receipt, canonical, validationErrors, reviewStatus };
}

export async function extractReceipt(
  provider: InferenceProvider,
  input: ExtractReceiptInput,
): Promise<ReceiptExtractionResult> {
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
