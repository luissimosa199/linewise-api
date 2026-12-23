import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Receipt } from './receipt-normalization';

export const MathReconciliationStatusSchema = z.enum([
  'verified',
  'mismatch',
  'overridden',
]);
export type MathReconciliationStatus = z.infer<
  typeof MathReconciliationStatusSchema
>;

export const MathTaxModeSchema = z.enum(['inclusive', 'exclusive', 'unknown']);
export type MathTaxMode = z.infer<typeof MathTaxModeSchema>;

export const MathReconciliationFlagSchema = z.enum([
  'LINE_MATH_MISMATCH',
  'SUBTOTAL_MISMATCH',
  'GRAND_TOTAL_MISMATCH',
  'POSSIBLE_MISSING_ITEM',
  'POSSIBLE_OVERCOUNT_OR_DUPLICATE',
  'MISSING_EXTRACTED_TOTAL',
  'NO_LINE_ITEMS',
  'TAX_INCLUSIVE_MATCH',
]);
export type MathReconciliationFlag = z.infer<
  typeof MathReconciliationFlagSchema
>;

export const MismatchedLineItemSchema = z.object({
  index: z.number().int().nonnegative(),
  expected_total: z.number().finite(),
  extracted_total: z.number().finite(),
  delta: z.number().finite(),
  confidence: z.number().finite().min(0).max(1),
});
export type MismatchedLineItem = z.infer<typeof MismatchedLineItemSchema>;

export const MathOverrideAuditSchema = z.object({
  reason: z.string().trim().min(1).max(64),
  note: z.string().trim().max(280).nullable().optional(),
  delta_accepted: z.number().finite(),
  overridden_by: z.string().trim().min(1),
  overridden_at: z.string().trim().min(1),
});
export type MathOverrideAudit = z.infer<typeof MathOverrideAuditSchema>;

export const TaxBreakdownLineSchema = z.object({
  label: z.string().trim().min(1).max(120),
  category: z.enum(['tax', 'perception']),
  rate: z.number().finite().min(0).max(100).nullable().optional(),
  amount: z.number().finite(),
  gl_account: z.string().trim().max(120).nullable().optional(),
});
export type TaxBreakdownLine = z.infer<typeof TaxBreakdownLineSchema>;

export const MathReconciliationReportSchema = z.object({
  status: MathReconciliationStatusSchema,
  tax_mode: MathTaxModeSchema,
  computed_subtotal: z.number().finite(),
  computed_total: z.number().finite(),
  extracted_total: z.number().finite().nullable(),
  delta: z.number().finite(),
  mismatched_line_indices: z.array(MismatchedLineItemSchema),
  flags: z.array(MathReconciliationFlagSchema),
  currency: z.string().optional(),
  tolerance_cents: z.number().int().nonnegative().optional(),
  override: MathOverrideAuditSchema.optional(),
});
export type MathReconciliationReport = z.infer<
  typeof MathReconciliationReportSchema
>;

export type ReconcileLineItemInput = {
  name?: string | null;
  quantity?: string | number | null;
  unit_price?: string | number | null;
  total?: string | number | null;
  confidence?: number | null;
};

export type ReconcileDiscountInput =
  | string
  | number
  | {
      amount?: string | number | null;
      total?: string | number | null;
      desc_amount?: string | number | null;
    };

export type ReconcileMathInput = {
  line_items: ReconcileLineItemInput[];
  subtotal?: string | number | null;
  taxes?: string | number | null;
  perceptions?: string | number | null;
  discounts?: ReconcileDiscountInput[];
  total?: string | number | null;
  currency?: string | null;
  transcript?: string | null;
  override?: Partial<MathOverrideAudit> | null;
};

export type ReconcileMathOptions = {
  rowToleranceCents?: number;
  grandTotalToleranceCents?: number;
  currencyTolerancesCents?: Record<string, number>;
};

export const DEFAULT_ROW_TOLERANCE_CENTS = 1;
export const DEFAULT_GRAND_TOTAL_TOLERANCE_CENTS = 2;

export const DEFAULT_CURRENCY_TOLERANCES_CENTS: Readonly<
  Record<string, number>
> = {
  ARS: 2,
  USD: 2,
  EUR: 2,
  MXN: 2,
  PEN: 2,
  COP: 5,
  CLP: 5,
};

const TAX_INCLUSIVE_TRANSCRIPT_PATTERN =
  /\b(?:iva\s+(?:contenido|incluido|incl\.?)|transparencia\s+fiscal|ley\s*27\.?743|consumidor\s+final|r[eé]gimen\s+de\s+transparencia)\b/i;

const PERCEPTION_LABEL_PATTERN =
  /\b(?:percepci[oó]n|percep\.?|iibb|ing\.?\s*brut|retenci[oó]n|imp\.?\s*intern)\b/i;

function parseDecimal(
  value: string | number | null | undefined,
): Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return new Decimal(value);
  }
  const cleaned = value.trim().replace(/[$\s]/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',')
    ? cleaned.replaceAll('.', '').replace(',', '.')
    : cleaned;
  try {
    const dec = new Decimal(normalized);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

export function toMinorUnits(
  value: string | number | null | undefined,
): number | null {
  const dec = parseDecimal(value);
  if (!dec) return null;
  return dec.mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

export function fromMinorUnits(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

function resolveGrandTotalToleranceCents(
  currency: string | null | undefined,
  options?: ReconcileMathOptions,
): number {
  if (
    options?.grandTotalToleranceCents !== undefined &&
    Number.isInteger(options.grandTotalToleranceCents) &&
    options.grandTotalToleranceCents >= 0
  ) {
    return options.grandTotalToleranceCents;
  }
  const code = currency?.trim().toUpperCase();
  if (code) {
    const custom = options?.currencyTolerancesCents?.[code];
    if (custom !== undefined && Number.isInteger(custom) && custom >= 0) {
      return custom;
    }
    const builtIn = DEFAULT_CURRENCY_TOLERANCES_CENTS[code];
    if (builtIn !== undefined) {
      return builtIn;
    }
  }
  return DEFAULT_GRAND_TOTAL_TOLERANCE_CENTS;
}

function extractDiscountCents(discount: ReconcileDiscountInput): number {
  const raw: string | number | null | undefined =
    typeof discount === 'string' || typeof discount === 'number'
      ? discount
      : discount.amount ?? discount.desc_amount ?? discount.total;
  const cents = toMinorUnits(raw);
  return cents === null ? 0 : Math.abs(cents);
}

function computeLineConfidence(
  item: ReconcileLineItemInput,
  deltaCents: number,
  expectedCents: number,
): number {
  if (
    typeof item.confidence === 'number' &&
    Number.isFinite(item.confidence) &&
    item.confidence >= 0 &&
    item.confidence <= 1
  ) {
    return Number(item.confidence.toFixed(2));
  }
  const presentCount = [
    item.name?.trim() ? item.name : null,
    parseDecimal(item.quantity),
    parseDecimal(item.unit_price),
    parseDecimal(item.total),
  ].filter((v) => v !== null).length;
  const base = presentCount / 4;
  const denom = Math.max(Math.abs(expectedCents), 100);
  const ratioPenalty = Math.min(0.6, (Math.abs(deltaCents) / denom) * 0.5);
  return Number(Math.max(0.1, Math.min(1, base - ratioPenalty)).toFixed(2));
}

export function reconcileMath(
  input: ReconcileMathInput,
  options?: ReconcileMathOptions,
): MathReconciliationReport {
  const rowToleranceCents =
    options?.rowToleranceCents !== undefined &&
    Number.isInteger(options.rowToleranceCents) &&
    options.rowToleranceCents >= 0
      ? options.rowToleranceCents
      : DEFAULT_ROW_TOLERANCE_CENTS;
  const currency = input.currency?.trim().toUpperCase() || undefined;
  const totalToleranceCents = resolveGrandTotalToleranceCents(
    currency,
    options,
  );

  const flags = new Set<MathReconciliationFlag>();
  const mismatchedLines: MismatchedLineItem[] = [];

  let computedSubtotalCents = 0;

  input.line_items.forEach((item, index) => {
    const qtyDec = parseDecimal(item.quantity);
    const unitPriceDec = parseDecimal(item.unit_price);
    const extractedTotalCents = toMinorUnits(item.total);

    if (extractedTotalCents !== null) {
      computedSubtotalCents += extractedTotalCents;
    }

    // Verify row math whenever quantity, unit_price, and line_total are all present.
    // Weight items or lump-sum lines without a unit price skip the multiplication check.
    if (
      qtyDec !== null &&
      unitPriceDec !== null &&
      extractedTotalCents !== null &&
      qtyDec.gt(0)
    ) {
      const expectedRowCents = qtyDec
        .mul(unitPriceDec)
        .mul(100)
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
        .toNumber();
      const rowDeltaCents = extractedTotalCents - expectedRowCents;
      if (Math.abs(rowDeltaCents) > rowToleranceCents) {
        flags.add('LINE_MATH_MISMATCH');
        mismatchedLines.push({
          index,
          expected_total: fromMinorUnits(expectedRowCents),
          extracted_total: fromMinorUnits(extractedTotalCents),
          delta: fromMinorUnits(rowDeltaCents),
          confidence: computeLineConfidence(
            item,
            rowDeltaCents,
            expectedRowCents,
          ),
        });
      }
    }
  });

  const extractedSubtotalCents = toMinorUnits(input.subtotal);
  if (
    extractedSubtotalCents !== null &&
    Math.abs(computedSubtotalCents - extractedSubtotalCents) >
      totalToleranceCents
  ) {
    flags.add('SUBTOTAL_MISMATCH');
  }

  const taxCents = Math.max(0, toMinorUnits(input.taxes) ?? 0);
  const perceptionCents = Math.max(0, toMinorUnits(input.perceptions) ?? 0);
  const discountCents = (input.discounts ?? []).reduce<number>(
    (sum, discount) => sum + extractDiscountCents(discount),
    0,
  );

  const exclusiveTotalCents =
    computedSubtotalCents + taxCents + perceptionCents - discountCents;
  const inclusiveTotalCents = computedSubtotalCents - discountCents;
  const inclusiveWithPerceptionsCents =
    computedSubtotalCents + perceptionCents - discountCents;

  const extractedTotalCents = toMinorUnits(input.total);
  const transcriptHasInclusiveSignal = Boolean(
    input.transcript && TAX_INCLUSIVE_TRANSCRIPT_PATTERN.test(input.transcript),
  );

  let taxMode: MathTaxMode = 'unknown';
  let computedTotalCents = exclusiveTotalCents;
  let deltaCents = 0;

  if (extractedTotalCents === null) {
    flags.add('MISSING_EXTRACTED_TOTAL');
    flags.add('GRAND_TOTAL_MISMATCH');
    computedTotalCents = exclusiveTotalCents;
    deltaCents = 0;
  } else {
    const exclusiveDeltaCents = extractedTotalCents - exclusiveTotalCents;
    const inclusiveDeltaCents = extractedTotalCents - inclusiveTotalCents;
    const inclusivePercepDeltaCents =
      extractedTotalCents - inclusiveWithPerceptionsCents;

    if (input.line_items.length === 0 && extractedTotalCents !== 0) {
      flags.add('NO_LINE_ITEMS');
    }

    if (taxCents === 0 && perceptionCents === 0) {
      computedTotalCents = exclusiveTotalCents;
      deltaCents = exclusiveDeltaCents;
      if (Math.abs(deltaCents) <= totalToleranceCents) {
        taxMode = transcriptHasInclusiveSignal ? 'inclusive' : 'unknown';
        if (transcriptHasInclusiveSignal) {
          flags.add('TAX_INCLUSIVE_MATCH');
        }
      } else {
        taxMode = 'unknown';
      }
    } else if (Math.abs(exclusiveDeltaCents) <= totalToleranceCents) {
      taxMode = 'exclusive';
      computedTotalCents = exclusiveTotalCents;
      deltaCents = exclusiveDeltaCents;
    } else if (Math.abs(inclusiveDeltaCents) <= totalToleranceCents) {
      taxMode = 'inclusive';
      computedTotalCents = inclusiveTotalCents;
      deltaCents = inclusiveDeltaCents;
      flags.add('TAX_INCLUSIVE_MATCH');
    } else if (
      perceptionCents > 0 &&
      Math.abs(inclusivePercepDeltaCents) <= totalToleranceCents
    ) {
      taxMode = 'inclusive';
      computedTotalCents = inclusiveWithPerceptionsCents;
      deltaCents = inclusivePercepDeltaCents;
      flags.add('TAX_INCLUSIVE_MATCH');
    } else {
      // Neither exclusive nor inclusive matched within tolerance.
      // Pick the closest equation (defaulting to exclusive on ties) for the clearest delta.
      const candidates = [
        {
          total: exclusiveTotalCents,
          delta: exclusiveDeltaCents,
          abs: Math.abs(exclusiveDeltaCents),
        },
        {
          total: inclusiveTotalCents,
          delta: inclusiveDeltaCents,
          abs: Math.abs(inclusiveDeltaCents),
        },
        ...(perceptionCents > 0
          ? [
              {
                total: inclusiveWithPerceptionsCents,
                delta: inclusivePercepDeltaCents,
                abs: Math.abs(inclusivePercepDeltaCents),
              },
            ]
          : []),
      ].sort((a, b) => a.abs - b.abs);

      computedTotalCents = candidates[0].total;
      deltaCents = candidates[0].delta;
      taxMode = 'unknown';
    }

    if (Math.abs(deltaCents) > totalToleranceCents) {
      flags.add('GRAND_TOTAL_MISMATCH');
      if (deltaCents > totalToleranceCents) {
        flags.add('POSSIBLE_MISSING_ITEM');
      } else if (deltaCents < -totalToleranceCents) {
        flags.add('POSSIBLE_OVERCOUNT_OR_DUPLICATE');
      }
    }
  }

  const hasMismatch =
    mismatchedLines.length > 0 ||
    flags.has('GRAND_TOTAL_MISMATCH') ||
    flags.has('SUBTOTAL_MISMATCH') ||
    flags.has('MISSING_EXTRACTED_TOTAL') ||
    flags.has('NO_LINE_ITEMS');

  let status: MathReconciliationStatus = hasMismatch ? 'mismatch' : 'verified';
  let parsedOverride: MathOverrideAudit | undefined;

  if (input.override) {
    const candidate = MathOverrideAuditSchema.safeParse({
      ...input.override,
      delta_accepted:
        input.override.delta_accepted ?? fromMinorUnits(deltaCents),
    });
    if (candidate.success) {
      parsedOverride = candidate.data;
      if (hasMismatch) {
        status = 'overridden';
      }
    }
  }

  return {
    status,
    tax_mode: taxMode,
    computed_subtotal: fromMinorUnits(computedSubtotalCents),
    computed_total: fromMinorUnits(computedTotalCents),
    extracted_total:
      extractedTotalCents !== null ? fromMinorUnits(extractedTotalCents) : null,
    delta: fromMinorUnits(deltaCents),
    mismatched_line_indices: mismatchedLines,
    flags: Array.from(flags),
    ...(currency ? { currency } : {}),
    tolerance_cents: totalToleranceCents,
    ...(parsedOverride ? { override: parsedOverride } : {}),
  };
}

export function reconcileReceiptMath(
  receipt: Receipt,
  options?: ReconcileMathOptions & {
    transcript?: string | null;
    subtotal?: string | number | null;
    taxes?: string | number | null;
    perceptions?: string | number | null;
    currency?: string | null;
    override?: Partial<MathOverrideAudit> | null;
  },
): MathReconciliationReport {
  const header = receipt.tickets[0] as Receipt['tickets'][0] & {
    currency?: string | null;
  };

  let inferredTaxCents = 0;
  let inferredPerceptionCents = 0;
  const discounts: ReconcileDiscountInput[] = [];

  for (const adj of receipt.adjustments ?? []) {
    const cents = toMinorUnits(adj.total);
    if (cents === null || cents === 0) continue;
    if (cents < 0) {
      discounts.push({ amount: fromMinorUnits(Math.abs(cents)) });
    } else if (PERCEPTION_LABEL_PATTERN.test(adj.name ?? '')) {
      inferredPerceptionCents += cents;
    } else {
      inferredTaxCents += cents;
    }
  }

  const canonicalTaxes = receipt.canonical?.totals?.taxes;
  const canonicalPerceptions = receipt.canonical?.totals?.perceptions;

  const taxes =
    options?.taxes !== undefined
      ? options.taxes
      : inferredTaxCents > 0
      ? fromMinorUnits(inferredTaxCents)
      : canonicalTaxes ?? 0;

  const perceptions =
    options?.perceptions !== undefined
      ? options.perceptions
      : inferredPerceptionCents > 0
      ? fromMinorUnits(inferredPerceptionCents)
      : canonicalPerceptions ?? 0;

  return reconcileMath(
    {
      line_items: (receipt.items ?? []).map((item, idx) => ({
        name: item.name,
        quantity: item.quantity,
        unit_price: item.price,
        total: item.total,
        confidence: receipt.canonical?.line_items?.[idx]?.confidence ?? null,
      })),
      subtotal: options?.subtotal ?? null,
      taxes,
      perceptions,
      discounts,
      total: header?.total_amount ?? null,
      currency: options?.currency ?? header?.currency ?? 'ARS',
      transcript: options?.transcript ?? null,
      override: options?.override ?? null,
    },
    options,
  );
}
