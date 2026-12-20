import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import {
  normalizeTaxId,
  normalizeVendorName,
  VendorMemoryService,
} from './vendor-memory.service';
import { ReceiptUploadsService } from '../receipt-uploads/receipt-uploads.service';

interface StoredRule {
  id: string;
  user_email: string;
  match_tax_id: string | null;
  match_vendor_normalized: string | null;
  canonical_vendor_name: string | null;
  default_category: string | null;
  default_gl_account: string | null;
  default_tax_code: string | null;
  field_overrides: Record<string, unknown>;
  auto_approve: boolean;
  retroactive: boolean;
  hit_count: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

interface StoredTicket {
  id: string;
  user_email: string;
  supermarket: string;
  tax_id: string;
  category: string;
  provenance: Record<string, unknown>;
}

function createInMemoryDb() {
  const rules: StoredRule[] = [];
  const tickets: StoredTicket[] = [];

  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (
      sql.includes('FROM vendor_memory_rules') &&
      sql.includes('match_tax_id = $2')
    ) {
      const [userEmail, taxId] = params as [string, string];
      const activeOnly = sql.includes('is_active = true');
      return rules.filter(
        (r) =>
          r.user_email === userEmail &&
          r.match_tax_id === taxId &&
          (!activeOnly || r.is_active),
      );
    }

    if (
      sql.includes('FROM vendor_memory_rules') &&
      sql.includes('match_vendor_normalized = $2')
    ) {
      const [userEmail, vendorNorm] = params as [string, string];
      const activeOnly = sql.includes('is_active = true');
      return rules.filter(
        (r) =>
          r.user_email === userEmail &&
          r.match_vendor_normalized === vendorNorm &&
          (!activeOnly || r.is_active),
      );
    }

    if (
      sql.includes('FROM vendor_memory_rules') &&
      sql.includes('WHERE id = $1 AND user_email = $2')
    ) {
      const [id, userEmail] = params as [string, string];
      return rules.filter((r) => r.id === id && r.user_email === userEmail);
    }

    if (
      sql.includes('FROM vendor_memory_rules') &&
      sql.includes('WHERE user_email = $1')
    ) {
      const [userEmail] = params as [string];
      return rules.filter((r) => r.user_email === userEmail);
    }

    if (sql.includes('INSERT INTO vendor_memory_rules')) {
      const [
        id,
        user_email,
        match_tax_id,
        match_vendor_normalized,
        canonical_vendor_name,
        default_category,
        default_gl_account,
        default_tax_code,
        field_overrides_json,
        auto_approve,
        retroactive,
        is_active,
      ] = params as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string,
        boolean,
        boolean,
        boolean,
      ];
      const row: StoredRule = {
        id,
        user_email,
        match_tax_id,
        match_vendor_normalized,
        canonical_vendor_name,
        default_category,
        default_gl_account,
        default_tax_code,
        field_overrides: JSON.parse(field_overrides_json),
        auto_approve,
        retroactive,
        hit_count: 0,
        is_active,
        created_at: new Date(),
        updated_at: new Date(),
      };
      rules.push(row);
      return [row];
    }

    if (
      sql.includes('UPDATE vendor_memory_rules') &&
      sql.includes('hit_count = hit_count + 1')
    ) {
      const [id, userEmail] = params as [string, string];
      const target = rules.find(
        (r) => r.id === id && r.user_email === userEmail,
      );
      if (target) target.hit_count += 1;
      return [];
    }

    if (
      sql.includes('UPDATE vendor_memory_rules') &&
      sql.includes('hit_count = hit_count + $3')
    ) {
      const [id, userEmail, delta] = params as [string, string, number];
      const target = rules.find(
        (r) => r.id === id && r.user_email === userEmail,
      );
      if (target) target.hit_count += delta;
      return [];
    }

    if (sql.includes('UPDATE vendor_memory_rules')) {
      const [
        id,
        user_email,
        match_tax_id,
        match_vendor_normalized,
        canonical_vendor_name,
        default_category,
        default_gl_account,
        default_tax_code,
        field_overrides_json,
        auto_approve,
        retroactive,
        is_active,
      ] = params as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string,
        boolean,
        boolean,
        boolean,
      ];
      const target = rules.find(
        (r) => r.id === id && r.user_email === user_email,
      );
      if (!target) return [];
      const isCoalesce = sql.includes('COALESCE($3, match_tax_id)');
      target.match_tax_id = isCoalesce
        ? match_tax_id ?? target.match_tax_id
        : match_tax_id;
      target.match_vendor_normalized = isCoalesce
        ? match_vendor_normalized ?? target.match_vendor_normalized
        : match_vendor_normalized;
      target.canonical_vendor_name = isCoalesce
        ? canonical_vendor_name ?? target.canonical_vendor_name
        : canonical_vendor_name;
      target.default_category = default_category;
      target.default_gl_account = default_gl_account;
      target.default_tax_code = default_tax_code;
      target.field_overrides = JSON.parse(field_overrides_json);
      target.auto_approve = auto_approve;
      target.retroactive = retroactive;
      target.is_active = is_active;
      target.updated_at = new Date();
      return [target];
    }

    if (sql.includes('DELETE FROM vendor_memory_rules')) {
      const [id, userEmail] = params as [string, string];
      const idx = rules.findIndex(
        (r) => r.id === id && r.user_email === userEmail,
      );
      if (idx === -1) return [];
      const [removed] = rules.splice(idx, 1);
      return [{ id: removed.id }];
    }

    if (
      sql.includes('FROM tickets') &&
      sql.includes('WHERE id = $1 AND user_email = $2')
    ) {
      const [id, userEmail] = params as [string, string];
      return tickets.filter((t) => t.id === id && t.user_email === userEmail);
    }

    if (sql.includes('FROM tickets') && sql.includes('WHERE user_email = $1')) {
      const [userEmail] = params as [string];
      return tickets.filter((t) => t.user_email === userEmail);
    }

    if (sql.includes('UPDATE tickets') && sql.includes('SET category = $3')) {
      const [id, userEmail, category, supermarket, provenanceJson] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      const target = tickets.find(
        (t) => t.id === id && t.user_email === userEmail,
      );
      if (target) {
        target.category = category;
        target.supermarket = supermarket;
        target.provenance = JSON.parse(provenanceJson);
      }
      return [];
    }

    return [];
  });

  return {
    rules,
    tickets,
    dataSource: { query } as unknown as DataSource,
  };
}

describe('VendorMemoryService', () => {
  it('normalizes CUIT/RFC/EIN tax IDs and accented/punctuated vendor names', () => {
    expect(normalizeTaxId('30-54808315-6')).toBe('30548083156');
    expect(normalizeTaxId(' 30.54808315/6 ')).toBe('30548083156');
    expect(normalizeTaxId('   ')).toBeNull();

    expect(normalizeVendorName('COTO C.I.C.S.A.')).toBe('coto cicsa');
    expect(normalizeVendorName('Café Martínez — Suc. 4')).toBe(
      'cafe martinez suc 4',
    );
    expect(normalizeVendorName('')).toBeNull();
  });

  it('rejects rules without either tax ID or vendor name', async () => {
    const db = createInMemoryDb();
    const service = new VendorMemoryService(db.dataSource);
    await expect(
      service.createOrUpsert('alice@example.com', { default_category: 'Food' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('prefers exact tax_id match over vendor_name match and enforces strict tenant isolation', async () => {
    const db = createInMemoryDb();
    const service = new VendorMemoryService(db.dataSource);

    await service.createOrUpsert('alice@example.com', {
      canonical_vendor_name: 'Coto',
      default_category: 'Groceries (by name)',
    });
    const { rule: taxRule } = await service.createOrUpsert(
      'alice@example.com',
      {
        match_tax_id: '30-54808315-6',
        canonical_vendor_name: 'Coto CICSA',
        default_category: 'Supermarket (by tax_id)',
        default_gl_account: '5100-GROC',
        default_tax_code: 'IVA-21',
        auto_approve: true,
      },
    );

    // Alice matches tax_id rule with priority over vendor name rule
    const aliceApplied = await service.applyRuleToDocument(
      'alice@example.com',
      {
        supermarket: 'COTO',
        taxId: '30548083156',
        mathVerified: true,
      },
    );

    expect(aliceApplied.matched).toBe(true);
    expect(aliceApplied.rule?.id).toBe(taxRule.id);
    expect(aliceApplied.supermarket).toBe('Coto CICSA');
    expect(aliceApplied.category).toBe('Supermarket (by tax_id)');
    expect(aliceApplied.reviewStatus).toBe('verified');
    expect(aliceApplied.provenancePatch).toMatchObject({
      vendor_rule_id: taxRule.id,
      gl_account: '5100-GROC',
      tax_code: 'IVA-21',
    });
    expect(aliceApplied.appliedFields).toEqual(
      expect.arrayContaining([
        'supermarket',
        'category',
        'gl_account',
        'tax_code',
        'review_status',
      ]),
    );
    expect(db.rules.find((r) => r.id === taxRule.id)?.hit_count).toBe(1);

    // Bob has no rules — Alice's rules never leak to Bob
    const bobApplied = await service.applyRuleToDocument('bob@example.com', {
      supermarket: 'COTO',
      taxId: '30548083156',
      mathVerified: true,
    });
    expect(bobApplied.matched).toBe(false);

    // Bob cannot update or delete Alice's rule
    await expect(
      service.update(taxRule.id, 'bob@example.com', {
        default_category: 'Hacked',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.remove(taxRule.id, 'bob@example.com'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not clobber explicitly user-edited values when applying a rule', async () => {
    const db = createInMemoryDb();
    const service = new VendorMemoryService(db.dataSource);

    await service.createOrUpsert('alice@example.com', {
      match_tax_id: '30-99999999-1',
      canonical_vendor_name: 'Disco Supermercados',
      default_category: 'Groceries',
    });

    const applied = await service.applyRuleToDocument('alice@example.com', {
      taxId: '30-99999999-1',
      supermarket: 'Custom Name',
      category: 'Office Pantry',
      explicitFields: { supermarket: true, category: true },
    });

    expect(applied.matched).toBe(true);
    expect(applied.supermarket).toBe('Custom Name');
    expect(applied.category).toBe('Office Pantry');
    expect(applied.appliedFields).toEqual([]);
  });

  it('learns from an owned ticket, upserts cleanly, and applies retroactively when enabled', async () => {
    const db = createInMemoryDb();
    const service = new VendorMemoryService(db.dataSource);
    const ticketId = '11111111-1111-4111-8111-111111111111';
    const otherTicketId = '22222222-2222-4222-8222-222222222222';
    const bobTicketId = '33333333-3333-4333-8333-333333333333';

    db.tickets.push(
      {
        id: ticketId,
        user_email: 'alice@example.com',
        supermarket: 'Café Martínez',
        tax_id: '30-11223344-5',
        category: 'Meals & Coffee',
        provenance: {},
      },
      {
        id: otherTicketId,
        user_email: 'alice@example.com',
        supermarket: 'CAFE MARTINEZ',
        tax_id: '',
        category: '',
        provenance: {},
      },
      {
        id: bobTicketId,
        user_email: 'bob@example.com',
        supermarket: 'Café Martínez',
        tax_id: '30-11223344-5',
        category: '',
        provenance: {},
      },
    );

    const { rule, updatedTickets } = await service.learnFromTicket(
      'alice@example.com',
      ticketId,
      { retroactive: true },
    );

    expect(rule.match_tax_id).toBe('30112233445');
    expect(rule.match_vendor_normalized).toBe('cafe martinez');
    expect(rule.default_category).toBe('Meals & Coffee');
    expect(updatedTickets).toBe(1);

    // Alice's other matching ticket got backfilled; Bob's ticket stayed untouched
    expect(db.tickets.find((t) => t.id === otherTicketId)?.category).toBe(
      'Meals & Coffee',
    );
    expect(
      db.tickets.find((t) => t.id === otherTicketId)?.provenance,
    ).toMatchObject({ vendor_rule_id: rule.id });
    expect(db.tickets.find((t) => t.id === bobTicketId)?.category).toBe('');
  });

  it('auto-applies vendor rule during ReceiptUploadsService.saveToTickets and records provenance', async () => {
    const db = createInMemoryDb();
    const vendorMemory = new VendorMemoryService(db.dataSource);

    const { rule } = await vendorMemory.createOrUpsert('demo@example.com', {
      canonical_vendor_name: 'Disco',
      default_category: 'Supermercado',
      default_gl_account: '6200',
      auto_approve: true,
    });

    const insertedTickets: Array<unknown[]> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM receipt_uploads')) {
          return [
            {
              id: '11111111-1111-4111-8111-111111111111',
              status: 'saved',
              parse_result: {
                tickets: [
                  {
                    supermarket: 'DISCO',
                    address: 'Av 1',
                    date: '2026-12-10',
                    payment_method: 'Card',
                    total_amount: '100.00',
                  },
                ],
                items: [
                  { name: 'Milk', quantity: '1', price: '100', total: '100' },
                ],
                adjustments: [],
              },
              parse_error: null,
              ticket_id: null,
            },
          ];
        }
        if (sql.includes('INSERT INTO tickets')) {
          insertedTickets.push(params);
          return [];
        }
        return db.dataSource.query(sql, params);
      }),
    };

    const txDb = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
        cb(manager),
      ),
    } as unknown as DataSource;

    const uploadsService = new ReceiptUploadsService(txDb, vendorMemory);
    await uploadsService.saveToTickets(
      '11111111-1111-4111-8111-111111111111',
      'demo@example.com',
    );

    expect(insertedTickets).toHaveLength(1);
    const params = insertedTickets[0];
    // index 10 = category, index 13 = review_status, index 15 = provenance json
    expect(params[10]).toBe('Supermercado');
    expect(params[13]).toBe('verified');
    expect(JSON.parse(String(params[15]))).toMatchObject({
      source: 'receipt_upload',
      vendor_rule_id: rule.id,
      gl_account: '6200',
    });
    expect(db.rules.find((r) => r.id === rule.id)?.hit_count).toBe(1);
  });
});
