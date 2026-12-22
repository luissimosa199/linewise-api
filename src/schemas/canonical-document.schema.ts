import { z } from 'zod';
import type { Receipt } from '../receipt-uploads/receipt-normalization';

export type SchemaValidationError = {
  path: string;
  message: string;
  code: string;
};

const ConfidenceScoreSchema = z.number().finite().min(0).max(1);

export const CanonicalVendorSchema = z.object({
  name: z.string().min(1).nullable(),
  tax_id: z.string().nullable().default(null),
  address: z.string().nullable().default(null),
});

export const CanonicalDocumentMetaSchema = z.object({
  date: z.string().nullable(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, 'Currency must be a 3-letter uppercase ISO-4217 code'),
  document_number: z.string().nullable().default(null),
  payment_method: z.string().nullable().default(null),
});

export const CanonicalLineItemSchema = z.object({
  name: z.string().min(1),
  sku: z.string().nullable().optional(),
  quantity: z.number().finite().nonnegative(),
  unit_price: z.number().finite().nullable(),
  total: z.number().finite(),
  tax_rate: z.number().finite().min(0).max(100).nullable().optional(),
  confidence: ConfidenceScoreSchema,
});

export const CanonicalDiscountSchema = z.object({
  name: z.string().min(1),
  amount: z.number().finite().nonnegative(),
});

export const CanonicalTotalsSchema = z.object({
  subtotal: z.number().finite(),
  taxes: z.number().finite().nonnegative(),
  perceptions: z.number().finite().nonnegative(),
  discounts: z.array(CanonicalDiscountSchema),
  total: z.number().finite(),
});

export const CanonicalConfidenceSchema = z.object({
  overall: ConfidenceScoreSchema,
  fields: z.record(z.string(), ConfidenceScoreSchema),
});

export const CanonicalDocumentSchema = z.object({
  schema_version: z.literal('1.0').default('1.0'),
  vendor: CanonicalVendorSchema,
  document: CanonicalDocumentMetaSchema,
  line_items: z.array(CanonicalLineItemSchema),
  totals: CanonicalTotalsSchema,
  confidence: CanonicalConfidenceSchema,
  custom_fields: z.record(z.string(), z.unknown()).optional(),
});

export type CanonicalDocument = z.infer<typeof CanonicalDocumentSchema>;

export type CanonicalValidationResult = {
  valid: boolean;
  data?: CanonicalDocument;
  errors: SchemaValidationError[];
};

function parseFiniteNumber(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

export function validateCanonicalDocument(
  input: unknown,
): CanonicalValidationResult {
  const parsed = CanonicalDocumentSchema.safeParse(input);
  if (parsed.success) {
    return { valid: true, data: parsed.data, errors: [] };
  }
  const errors: SchemaValidationError[] = parsed.error.issues.map((issue) => ({
    path: issue.path.length ? issue.path.join('.') : '$',
    message: issue.message,
    code: issue.code,
  }));
  return { valid: false, errors };
}

export function receiptToCanonicalDocument(
  receipt: Receipt,
  options?: {
    currency?: string;
    taxId?: string | null;
    documentNumber?: string | null;
    customFields?: Record<string, unknown>;
  },
): CanonicalDocument {
  const header = receipt.tickets[0];
  const headerExt = header as typeof header & {
    currency?: string | null;
    tax_id?: string | null;
    document_number?: string | null;
  };

  const currency = (options?.currency ?? headerExt.currency ?? 'ARS')
    .trim()
    .toUpperCase();

  const fieldConfidence: Record<string, number> = {
    'vendor.name': header.supermarket ? 0.95 : 0.2,
    'vendor.address': header.address ? 0.9 : 0.5,
    'document.date': header.date ? 0.95 : 0.2,
    'document.payment_method': header.payment_method ? 0.9 : 0.5,
    'totals.total':
      parseFiniteNumber(header.total_amount) !== null ? 0.95 : 0.2,
  };

  const lineItems = receipt.items.map((item, idx) => {
    const qty = parseFiniteNumber(item.quantity);
    const total = parseFiniteNumber(item.total);
    const unitPrice = parseFiniteNumber(item.price);
    const presentCount = [item.name, qty, unitPrice, total].filter(
      (v) => v !== null && v !== '',
    ).length;
    const confidence = Number((presentCount / 4).toFixed(2));
    fieldConfidence[`line_items.${idx}`] = confidence;
    return {
      name: (item.name ?? 'Producto').trim() || 'Producto',
      sku: null,
      quantity: qty ?? 1,
      unit_price: unitPrice,
      total: total ?? 0,
      tax_rate: null,
      confidence,
    };
  });

  const discounts = receipt.adjustments
    .filter((adj) => (parseFiniteNumber(adj.total) ?? 0) < 0)
    .map((adj) => ({
      name: (adj.name ?? 'Descuento').trim() || 'Descuento',
      amount: round2(Math.abs(parseFiniteNumber(adj.total) ?? 0)),
    }));

  const taxes = round2(
    receipt.adjustments
      .filter((adj) => (parseFiniteNumber(adj.total) ?? 0) > 0)
      .reduce((sum, adj) => sum + (parseFiniteNumber(adj.total) ?? 0), 0),
  );

  const subtotal = round2(lineItems.reduce((sum, item) => sum + item.total, 0));
  const discountSum = round2(discounts.reduce((sum, d) => sum + d.amount, 0));
  const computedTotal = round2(subtotal + taxes - discountSum);
  const total = parseFiniteNumber(header.total_amount) ?? computedTotal;

  const scores = Object.values(fieldConfidence);
  const overall = scores.length
    ? Number((scores.reduce((sum, s) => sum + s, 0) / scores.length).toFixed(2))
    : 0;

  return {
    schema_version: '1.0',
    vendor: {
      name: header.supermarket?.trim() || null,
      tax_id: options?.taxId ?? headerExt.tax_id ?? null,
      address: header.address?.trim() || null,
    },
    document: {
      date: header.date ?? null,
      currency,
      document_number:
        options?.documentNumber ?? headerExt.document_number ?? null,
      payment_method: header.payment_method?.trim() || null,
    },
    line_items: lineItems,
    totals: {
      subtotal,
      taxes,
      perceptions: 0,
      discounts,
      total,
    },
    confidence: {
      overall,
      fields: fieldConfidence,
    },
    ...(options?.customFields ? { custom_fields: options.customFields } : {}),
  };
}

export function canonicalDocumentToReceipt(doc: CanonicalDocument): Receipt {
  const ticket = {
    supermarket: doc.vendor.name,
    address: doc.vendor.address,
    date: doc.document.date,
    payment_method: doc.document.payment_method,
    total_amount: doc.totals.total.toFixed(2),
    tax_id: doc.vendor.tax_id ?? null,
  };

  const items = doc.line_items.map((item) => ({
    name: item.name,
    quantity: item.quantity.toFixed(3),
    price: item.unit_price !== null ? item.unit_price.toFixed(2) : null,
    total: item.total.toFixed(2),
  }));

  const adjustments = [
    ...doc.totals.discounts.map((d) => ({
      name: d.name,
      total: (-Math.abs(d.amount)).toFixed(2),
    })),
    ...(doc.totals.taxes > 0
      ? [{ name: 'Taxes', total: doc.totals.taxes.toFixed(2) }]
      : []),
  ];

  return {
    tickets: [ticket],
    items,
    adjustments,
    ...(doc.custom_fields ? { custom_fields: doc.custom_fields } : {}),
  };
}
