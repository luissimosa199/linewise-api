import {
  fromMinorUnits,
  MathReconciliationReportSchema,
  reconcileMath,
  reconcileReceiptMath,
  toMinorUnits,
} from './math-reconciler';
import type { Receipt } from './receipt-normalization';

describe('deterministic math reconciler', () => {
  it('verifies exact tax-exclusive totals with IVA, percepciones, and discounts in integer cents', () => {
    const report = reconcileMath({
      currency: 'ARS',
      line_items: [
        { name: 'Resma A4', quantity: 2, unit_price: 5250.5, total: 10501.0 },
        { name: 'Toner', quantity: 1, unit_price: 20000.0, total: 20000.0 },
      ],
      subtotal: 30501.0,
      taxes: 6405.21, // IVA 21%
      perceptions: 1067.54, // IIBB CABA + PBA
      discounts: [{ amount: 500.0 }],
      total: 37473.75,
    });

    expect(MathReconciliationReportSchema.parse(report)).toEqual(report);
    expect(report.status).toBe('verified');
    expect(report.tax_mode).toBe('exclusive');
    expect(report.computed_subtotal).toBe(30501);
    expect(report.computed_total).toBe(37473.75);
    expect(report.extracted_total).toBe(37473.75);
    expect(report.delta).toBe(0);
    expect(report.mismatched_line_indices).toEqual([]);
    expect(report.flags).toEqual([]);
  });

  it('verifies tax-inclusive Argentine supermarket receipts with informational IVA breakdown', () => {
    // Coto / Disco style: item prices already include IVA 21%; informational IVA line is printed separately.
    const report = reconcileMath({
      currency: 'ARS',
      line_items: [
        {
          name: 'LECHE ENTERA 1L',
          quantity: 2,
          unit_price: 1500.0,
          total: 3000.0,
        },
        {
          name: 'ACEITE NATURA',
          quantity: 1,
          unit_price: 4200.0,
          total: 4200.0,
        },
      ],
      taxes: 1076.03, // Informational IVA Contenido 21%
      perceptions: 0,
      discounts: [{ amount: 1000.0 }],
      total: 6200.0,
    });

    expect(report.status).toBe('verified');
    expect(report.tax_mode).toBe('inclusive');
    expect(report.computed_subtotal).toBe(7200);
    expect(report.computed_total).toBe(6200);
    expect(report.extracted_total).toBe(6200);
    expect(report.delta).toBe(0);
    expect(report.flags).toContain('TAX_INCLUSIVE_MATCH');
    expect(report.mismatched_line_indices).toEqual([]);

    // Also detects tax_mode = 'inclusive' from transcript signal when taxes = 0.
    const fromTranscript = reconcileMath({
      currency: 'ARS',
      line_items: [{ name: 'PAN', quantity: 1, unit_price: 1000, total: 1000 }],
      taxes: 0,
      perceptions: 0,
      discounts: [],
      total: 1000,
      transcript:
        'COTO CICSA\nREGIMEN DE TRANSPARENCIA FISCAL LEY 27.743\nIVA CONTENIDO: $ 173,55\nTOTAL 1.000,00',
    });
    expect(fromTranscript.status).toBe('verified');
    expect(fromTranscript.tax_mode).toBe('inclusive');
    expect(fromTranscript.delta).toBe(0);
  });

  it('flags single-row qty * unit_price != line_total mismatch with exact index and delta', () => {
    const report = reconcileMath({
      currency: 'USD',
      line_items: [
        { name: 'Coffee', quantity: 2, unit_price: 4.5, total: 9.0 },
        { name: 'Sandwich', quantity: 3, unit_price: 8.0, total: 29.0 }, // Expected 24.00, delta +5.00
      ],
      taxes: 0,
      perceptions: 0,
      discounts: [],
      total: 38.0,
    });

    expect(report.status).toBe('mismatch');
    expect(report.flags).toContain('LINE_MATH_MISMATCH');
    expect(report.mismatched_line_indices).toHaveLength(1);
    expect(report.mismatched_line_indices[0]).toMatchObject({
      index: 1,
      expected_total: 24,
      extracted_total: 29,
      delta: 5,
    });
    expect(report.mismatched_line_indices[0].confidence).toBeGreaterThanOrEqual(
      0.1,
    );
    expect(report.mismatched_line_indices[0].confidence).toBeLessThanOrEqual(1);
  });

  it('flags missing/dropped line items causing grand-total mismatch and POSSIBLE_MISSING_ITEM', () => {
    const report = reconcileMath({
      currency: 'ARS',
      line_items: [
        { name: 'Leche', quantity: 1, unit_price: 2000, total: 2000 },
        { name: 'Pan', quantity: 1, unit_price: 1500, total: 1500 },
      ],
      taxes: 0,
      perceptions: 0,
      discounts: [],
      total: 5250,
    });

    expect(report.status).toBe('mismatch');
    expect(report.computed_total).toBe(3500);
    expect(report.extracted_total).toBe(5250);
    expect(report.delta).toBe(1750);
    expect(report.flags).toEqual(
      expect.arrayContaining(['GRAND_TOTAL_MISMATCH', 'POSSIBLE_MISSING_ITEM']),
    );
  });

  it('handles IEEE-754 float traps, weighted produce items, unit-price-absent items, and currency tolerances', () => {
    // 0.1 + 0.2 === 0.30 without floating point drift
    expect(toMinorUnits(0.1)).toBe(10);
    expect(toMinorUnits(0.2)).toBe(20);
    expect(fromMinorUnits(10 + 20)).toBe(0.3);

    const floatTrap = reconcileMath({
      currency: 'USD',
      line_items: [
        { name: 'Sticker A', quantity: 1, unit_price: 0.1, total: 0.1 },
        { name: 'Sticker B', quantity: 1, unit_price: 0.2, total: 0.2 },
      ],
      total: 0.3,
    });
    expect(floatTrap.status).toBe('verified');
    expect(floatTrap.delta).toBe(0);

    // Weighted produce: 0.345 kg * 4590.00 = 1583.55
    const weighted = reconcileMath({
      currency: 'ARS',
      line_items: [
        {
          name: 'TOMATE PERITA',
          quantity: '0.345',
          unit_price: '4590.00',
          total: '1583.55',
        },
        // Unit-price-absent weight item should not trigger row math failure
        {
          name: 'CARNE PICADA',
          quantity: '0.820',
          unit_price: null,
          total: '6120.00',
        },
      ],
      total: '7703.55',
    });
    expect(weighted.status).toBe('verified');
    expect(weighted.mismatched_line_indices).toEqual([]);
    expect(weighted.delta).toBe(0);

    // Within ±0.02 default tolerance passes as verified; ±0.03 fails for USD but passes for CLP (±0.05)
    const withinTwoCents = reconcileMath({
      currency: 'USD',
      line_items: [{ name: 'Item', quantity: 1, unit_price: 10, total: 10 }],
      total: 10.02,
    });
    expect(withinTwoCents.status).toBe('verified');
    expect(withinTwoCents.delta).toBe(0.02);

    const usdFail = reconcileMath({
      currency: 'USD',
      line_items: [{ name: 'Item', quantity: 1, unit_price: 10, total: 10 }],
      total: 10.04,
    });
    expect(usdFail.status).toBe('mismatch');

    const clpPass = reconcileMath({
      currency: 'CLP',
      line_items: [{ name: 'Item', quantity: 1, unit_price: 10, total: 10 }],
      total: 10.04,
    });
    expect(clpPass.status).toBe('verified');
  });

  it('supports subtotal verification, Receipt adapter with perceptions, and explicit override audit', () => {
    const receipt: Receipt = {
      tickets: [
        {
          supermarket: 'DISCO',
          address: null,
          date: '2026-12-10 10:00:00',
          payment_method: 'Visa',
          total_amount: '1155.00',
        },
      ],
      items: [
        {
          name: 'Item A',
          quantity: '1.000',
          price: '1000.00',
          total: '1000.00',
        },
      ],
      adjustments: [
        { name: 'IVA 21%', total: '210.00' },
        { name: 'Percepción IIBB CABA', total: '45.00' },
        { name: 'Descuento', total: '-100.00' },
      ],
    };

    const verified = reconcileReceiptMath(receipt);
    expect(verified.status).toBe('verified');
    expect(verified.tax_mode).toBe('exclusive');
    expect(verified.computed_total).toBe(1155);

    const overridden = reconcileMath({
      currency: 'USD',
      line_items: [{ name: 'Meal', quantity: 1, unit_price: 50, total: 50 }],
      total: 58,
      override: {
        reason: 'Tip',
        note: 'Handwritten gratuity',
        overridden_by: 'bookkeeper@example.com',
        overridden_at: '2026-12-22T20:00:00.000Z',
      },
    });
    expect(overridden.status).toBe('overridden');
    expect(overridden.delta).toBe(8);
    expect(overridden.override).toEqual({
      reason: 'Tip',
      note: 'Handwritten gratuity',
      delta_accepted: 8,
      overridden_by: 'bookkeeper@example.com',
      overridden_at: '2026-12-22T20:00:00.000Z',
    });
  });
});
