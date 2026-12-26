import { ConflictException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import {
  receiptId,
  ReceiptUploadsController,
} from './receipt-uploads.controller';
import { ReceiptUploadsService } from './receipt-uploads.service';
import * as storage from './receipt-storage';

describe('processed receipt previews', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists only unfiled uploads owned by the caller', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);
    await service.inbox('owner@example.com');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ORDER BY created_at DESC, id DESC'),
      ['owner@example.com'],
    );
    expect(query.mock.calls[0][0]).not.toContain('LIMIT 100');
  });

  it('checks ownership and completion before accessing private storage', async () => {
    const client = jest.spyOn(storage, 'createReceiptStorage');
    const query = jest.fn().mockResolvedValue([]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);
    await expect(
      service.preview('id', 'other@example.com'),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("user_email = $2 AND status = 'saved'"),
      ['id', 'other@example.com'],
    );
    await expect(
      service.original('id', 'other@example.com'),
    ).resolves.toBeNull();
    expect(client).not.toHaveBeenCalled();
  });

  it('prefers the display WebP preview, falls back to legacy JPEG, and reads original separately', async () => {
    const job = { bucket: 'private', object_key: 'receipts/id.png' };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const webp = Buffer.from('RIFF0000WEBP', 'ascii');
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const send = jest
      .fn()
      // 1. storePreview (legacy/OCR JPEG)
      .mockResolvedValueOnce({})
      // 2. storeDisplayPreview (display WebP)
      .mockResolvedValueOnce({})
      // 3. preview() -> hits .display.webp immediately
      .mockResolvedValueOnce({
        Body: { transformToByteArray: async () => webp },
      })
      // 4-5. preview() -> .display.webp missing, falls back to .processed.jpg
      .mockRejectedValueOnce({ name: 'NoSuchKey' })
      .mockResolvedValueOnce({
        Body: { transformToByteArray: async () => jpeg },
      })
      // 6-7. preview() -> both missing -> null
      .mockRejectedValueOnce({ name: 'NoSuchKey' })
      .mockRejectedValueOnce({ name: 'NoSuchKey' })
      // 8. original() -> reads raw object_key
      .mockResolvedValueOnce({
        Body: { transformToByteArray: async () => png },
      });
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);
    const query = jest.fn().mockResolvedValue([job]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);

    await storage.storePreview(client, job, jpeg);
    expect(send.mock.calls[0][0].input).toMatchObject({
      Bucket: 'private',
      Key: 'receipts/id.png.processed.jpg',
      Body: jpeg,
      ContentType: 'image/jpeg',
    });

    await storage.storeDisplayPreview(client, job, webp);
    expect(send.mock.calls[1][0].input).toMatchObject({
      Bucket: 'private',
      Key: 'receipts/id.png.display.webp',
      Body: webp,
      ContentType: 'image/webp',
    });

    await expect(service.preview('id', 'owner@example.com')).resolves.toEqual({
      bytes: webp,
      type: 'image/webp',
    });
    expect(send.mock.calls[2][0].input.Key).toBe(
      'receipts/id.png.display.webp',
    );

    await expect(service.preview('id', 'owner@example.com')).resolves.toEqual({
      bytes: jpeg,
      type: 'image/jpeg',
    });
    expect(send.mock.calls[3][0].input.Key).toBe(
      'receipts/id.png.display.webp',
    );
    expect(send.mock.calls[4][0].input.Key).toBe(
      'receipts/id.png.processed.jpg',
    );

    await expect(
      service.preview('id', 'owner@example.com'),
    ).resolves.toBeNull();

    await expect(service.original('id', 'owner@example.com')).resolves.toEqual({
      bytes: png,
      type: 'image/png',
    });
    expect(send.mock.calls[7][0].input.Key).toBe(job.object_key);
    expect(client.destroy).toHaveBeenCalledTimes(4);
  });

  it('stores and reads numbered page previews for multi-page PDFs', async () => {
    const job = { bucket: 'private', object_key: 'receipts/id.pdf' };
    const page1 = Buffer.from([0xff, 0xd8, 0xff, 0x01]);
    const page2 = Buffer.from([0xff, 0xd8, 0xff, 0x02]);
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Body: { transformToByteArray: async () => page2 },
      });
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);
    const query = jest.fn().mockResolvedValue([job]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);

    await storage.storePagePreviews(client, job, [
      { pageNumber: 1, jpeg: page1 },
      { pageNumber: 2, jpeg: page2 },
    ]);
    expect(send.mock.calls[0][0].input.Key).toBe(
      'receipts/id.pdf.processed.jpg',
    );
    expect(send.mock.calls[1][0].input.Key).toBe('receipts/id.pdf.page-2.jpg');

    await expect(
      service.preview('id', 'owner@example.com', 2),
    ).resolves.toEqual({ bytes: page2, type: 'image/jpeg' });
    expect(send.mock.calls[2][0].input.Key).toBe('receipts/id.pdf.page-2.jpg');
  });
});

describe('ReceiptUploadsController UUID v5 and page previews', () => {
  it('accepts both UUID v4 and deterministic UUID v5 upload IDs', async () => {
    const v4Id = '11111111-1111-4111-8111-111111111111';
    const v5Id = '056c577d-c1bc-5cf7-a98c-e99e094ff437';
    expect(receiptId.test(v4Id)).toBe(true);
    expect(receiptId.test(v5Id)).toBe(true);
    expect(receiptId.test('not-a-uuid')).toBe(false);

    const status = jest.fn().mockResolvedValue({
      id: v5Id,
      status: 'saved',
      parse_result: null,
      parse_error: null,
      ticket_id: null,
    });
    const preview = jest.fn().mockResolvedValue({
      bytes: Buffer.from([0xff, 0xd8, 0xff]),
      type: 'image/jpeg' as const,
    });
    const remove = jest.fn().mockResolvedValue({ deleted: true, id: v5Id });
    const controller = new ReceiptUploadsController({
      status,
      preview,
      remove,
    } as unknown as ReceiptUploadsService);

    const req = { user: { username: 'owner@example.com' } };
    await expect(controller.status(req, v5Id)).resolves.toMatchObject({
      id: v5Id,
      status: 'saved',
    });
    expect(status).toHaveBeenCalledWith(v5Id, 'owner@example.com');

    await controller.preview(req, v5Id, '3');
    expect(preview).toHaveBeenCalledWith(v5Id, 'owner@example.com', 3);

    await expect(controller.remove(req, v5Id)).resolves.toEqual({
      deleted: true,
      id: v5Id,
    });
    expect(remove).toHaveBeenCalledWith(v5Id, 'owner@example.com');
    await expect(controller.remove(req, 'not-a-uuid')).rejects.toBeInstanceOf(
      NotFoundException,
    );

    await expect(controller.preview(req, v5Id, '0')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(controller.preview(req, v5Id, 'abc')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('ReceiptUploadsService', () => {
  it('accepts PDF uploads and stores them as application/pdf', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const id = '056c577d-c1bc-5cf7-a98c-e99e094ff437';
    const send = jest.fn().mockResolvedValue({});
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);

    let insertedChecksum = '';
    const query = jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO receipt_uploads')) {
        insertedChecksum = String(params[4]);
        return [];
      }
      if (sql.includes('checksum, bucket, object_key')) {
        return [
          {
            id,
            status: 'uploading',
            content_type: 'application/pdf',
            parse_result: null,
            parse_error: null,
            ticket_id: null,
            checksum: insertedChecksum,
            bucket: 'uploads',
            object_key: `receipts/${id}.pdf`,
          },
        ];
      }
      if (sql.includes("SET status = 'awaiting_parser'")) {
        return [];
      }
      return [
        {
          id,
          status: 'awaiting_parser',
          content_type: 'application/pdf',
          parse_result: null,
          parse_error: null,
          ticket_id: null,
        },
      ];
    });
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);

    const created = await service.upload(id, pdfBytes, 'owner@example.com');
    expect(created).toMatchObject({
      id,
      status: 'awaiting_parser',
      content_type: 'application/pdf',
    });
    expect(send.mock.calls[0][0].input).toMatchObject({
      Key: `receipts/${id}.pdf`,
      ContentType: 'application/pdf',
    });
  });

  it("does not reuse another user's upload id", async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);
    await expect(
      service.upload(
        '11111111-1111-4111-8111-111111111111',
        Buffer.from([0xff, 0xd8, 0xff]),
        'other@example.com',
      ),
    ).resolves.toBeNull();
    expect(query.mock.calls[1][0]).toContain('user_email = $2');
    expect(query.mock.calls[1][1]).toEqual([
      '11111111-1111-4111-8111-111111111111',
      'other@example.com',
    ]);
  });

  it('returns parse_result, parse_error, and ticket_id from status', async () => {
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'saved',
      parse_result: {
        tickets: [
          {
            supermarket: 'DISCO',
            address: 'Av. Demo 123',
            date: '2026-12-10 12:00:00',
            payment_method: 'Visa Débito 1234',
            total_amount: '2300.00',
          },
        ],
        items: [
          {
            name: 'LECHE',
            quantity: '2.000',
            price: '1250.00',
            total: '2500.00',
          },
        ],
        adjustments: [{ name: 'DESCUENTO', total: '-200.00' }],
      },
      parse_error: null,
      ticket_id: null,
    };
    const database = {
      query: jest.fn().mockResolvedValue([row]),
    } as unknown as DataSource;

    const service = new ReceiptUploadsService(database);
    const result = await service.status(row.id, 'demo@example.com');
    expect(result).toEqual(row);
    expect(database.query).toHaveBeenCalledWith(
      expect.stringContaining('user_email = $2'),
      [row.id, 'demo@example.com'],
    );
  });

  it('saves a parsed receipt into tickets, ticket_items, and discounts and links ticket_id', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT id, status, parse_result')) {
          return [
            {
              id: '11111111-1111-4111-8111-111111111111',
              status: 'saved',
              parse_result: {
                tickets: [
                  {
                    supermarket: 'Disco',
                    address: 'Av. Demo 123',
                    date: '2026-12-10 12:00:00',
                    payment_method: 'Visa Débito 1234',
                    total_amount: '2300.00',
                  },
                ],
                items: [
                  {
                    name: 'LECHE ENTERA',
                    quantity: '2.000',
                    price: '1250.00',
                    total: '2500.00',
                  },
                ],
                adjustments: [{ name: 'DESCUENTO CLUB', total: '-200.00' }],
              },
              parse_error: null,
              ticket_id: null,
            },
          ];
        }
        return [];
      }),
    };
    const database = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
        cb(manager),
      ),
    } as unknown as DataSource;

    const service = new ReceiptUploadsService(database);
    const saved = await service.saveToTickets(
      '11111111-1111-4111-8111-111111111111',
      'demo@example.com',
    );

    expect(saved.already_saved).toBe(false);
    expect(saved.ticket_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    expect(queries[0].sql).toContain('user_email = $2');
    expect(queries[0].params).toEqual([
      '11111111-1111-4111-8111-111111111111',
      'demo@example.com',
    ]);

    const ticketInsert = queries.find((q) =>
      q.sql.includes('INSERT INTO tickets'),
    );
    expect(ticketInsert?.params[2]).toBe(2300);
    expect(ticketInsert?.params[7]).toBe('DISCO');
    expect(ticketInsert?.params[8]).toBe('ARS');
    expect(ticketInsert?.params[16]).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(ticketInsert?.params[18]).toBe('demo@example.com');

    const discountInsert = queries.find((q) =>
      q.sql.includes('INSERT INTO discounts'),
    );
    expect(discountInsert?.params[0]).toBe('DESCUENTO CLUB');
    expect(discountInsert?.params[1]).toBe(200);

    const linkUpdate = queries.find((q) =>
      q.sql.includes('UPDATE receipt_uploads SET ticket_id'),
    );
    expect(linkUpdate?.params).toEqual([
      '11111111-1111-4111-8111-111111111111',
      saved.ticket_id,
    ]);
  });

  it('is idempotent when ticket_id is already linked and rejects unparsed jobs', async () => {
    const alreadySavedManager = {
      query: jest.fn().mockResolvedValue([
        {
          id: '11111111-1111-4111-8111-111111111111',
          status: 'saved',
          parse_result: null,
          parse_error: null,
          ticket_id: '22222222-2222-4222-8222-222222222222',
        },
      ]),
    };
    const db1 = {
      transaction: jest.fn((cb: any) => cb(alreadySavedManager)),
    } as unknown as DataSource;
    const svc1 = new ReceiptUploadsService(db1);
    await expect(
      svc1.saveToTickets(
        '11111111-1111-4111-8111-111111111111',
        'demo@example.com',
      ),
    ).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'saved',
      ticket_id: '22222222-2222-4222-8222-222222222222',
      already_saved: true,
    });

    const pendingManager = {
      query: jest.fn().mockResolvedValue([
        {
          id: '11111111-1111-4111-8111-111111111111',
          status: 'processing',
          parse_result: null,
          parse_error: null,
          ticket_id: null,
        },
      ]),
    };
    const db2 = {
      transaction: jest.fn((cb: any) => cb(pendingManager)),
    } as unknown as DataSource;
    const svc2 = new ReceiptUploadsService(db2);
    await expect(
      svc2.saveToTickets(
        '11111111-1111-4111-8111-111111111111',
        'demo@example.com',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    const missingManager = { query: jest.fn().mockResolvedValue([]) };
    const db3 = {
      transaction: jest.fn((cb: any) => cb(missingManager)),
    } as unknown as DataSource;
    const svc3 = new ReceiptUploadsService(db3);
    await expect(
      svc3.saveToTickets(
        '11111111-1111-4111-8111-111111111111',
        'demo@example.com',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('removes an owned receipt upload and cleans up stored original and page previews', async () => {
    const id = '056c577d-c1bc-5cf7-a98c-e99e094ff437';
    const send = jest.fn().mockResolvedValue({});
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);

    const query = jest.fn().mockResolvedValueOnce([
      {
        id,
        bucket: 'uploads',
        object_key: `receipts/${id}.pdf`,
        parse_result: { page_count: 2 },
      },
    ]);
    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);

    await expect(service.remove(id, 'owner@example.com')).resolves.toEqual({
      deleted: true,
      id,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM receipt_uploads'),
      [id, 'owner@example.com'],
    );
    expect(send.mock.calls.map((call) => call[0].input.Key)).toEqual([
      `receipts/${id}.pdf`,
      `receipts/${id}.pdf.display.webp`,
      `receipts/${id}.pdf.processed.jpg`,
      `receipts/${id}.pdf.page-2.jpg`,
    ]);
    expect(client.destroy).toHaveBeenCalledTimes(1);

    const missingService = new ReceiptUploadsService({
      query: jest.fn().mockResolvedValue([]),
    } as unknown as DataSource);
    await expect(
      missingService.remove(id, 'other@example.com'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('applies category precedence: explicit override > vendor rule > LLM suggestion', async () => {
    const makeJob = () => ({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'saved',
      parse_result: {
        tickets: [
          {
            supermarket: 'Disco',
            address: 'Av. Demo 123',
            date: '2026-12-10 12:00:00',
            payment_method: 'Visa Débito 1234',
            total_amount: '100.00',
            category: 'Groceries',
          },
        ],
        items: [
          {
            name: 'LECHE',
            quantity: '1.000',
            price: '100.00',
            total: '100.00',
          },
        ],
        adjustments: [],
      },
      parse_error: null,
      ticket_id: null,
    });

    const runSave = async (
      vendorRuleCategory: string | null,
      overrideCategory?: string,
    ) => {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const manager = {
        query: jest.fn(async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('SELECT id, status, parse_result')) {
            return [makeJob()];
          }
          return [];
        }),
      };
      const database = {
        transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
          cb(manager),
        ),
      } as unknown as DataSource;
      const vendorMemory = {
        applyRuleToDocument: jest.fn().mockResolvedValue(
          vendorRuleCategory
            ? {
                matched: true,
                appliedFields: ['category'],
                supermarket: 'DISCO',
                category: vendorRuleCategory,
                provenancePatch: { vendor_rule_id: 'rule-1' },
              }
            : { matched: false, appliedFields: [], provenancePatch: {} },
        ),
      };
      const service = new ReceiptUploadsService(database, vendorMemory as any);
      await service.saveToTickets(
        '11111111-1111-4111-8111-111111111111',
        'demo@example.com',
        overrideCategory ? { category: overrideCategory } : undefined,
      );
      const insert = queries.find((q) => q.sql.includes('INSERT INTO tickets'));
      return {
        category: insert?.params[10],
        provenance: JSON.parse(String(insert?.params[15] ?? '{}')),
      };
    };

    // 1. No vendor rule, no override -> uses LLM suggestion and tags provenance
    const fromLlm = await runSave(null);
    expect(fromLlm.category).toBe('Groceries');
    expect(fromLlm.provenance.category_source).toBe('llm_suggested');

    // 2. Vendor rule exists -> overrides LLM suggestion
    const fromRule = await runSave('Office Pantry');
    expect(fromRule.category).toBe('Office Pantry');
    expect(fromRule.provenance.category_source).toBeUndefined();
    expect(fromRule.provenance.vendor_rule_id).toBe('rule-1');

    // 3. Explicit user override -> wins over both
    const fromOverride = await runSave(null, 'Custom Category');
    expect(fromOverride.category).toBe('Custom Category');
    expect(fromOverride.provenance.category_source).toBeUndefined();
  });

  it('persists math_reconciliation and chunk_summary, blocks auto-approval on mismatch, and records override audit', async () => {
    const makeMismatchedJob = () => ({
      id: '22222222-2222-4222-8222-222222222222',
      status: 'saved',
      parse_result: {
        tickets: [
          {
            supermarket: 'Disco',
            address: 'Av. Demo 123',
            date: '2026-12-10 12:00:00',
            payment_method: 'Visa',
            total_amount: '500.00',
          },
        ],
        items: [
          {
            name: 'LECHE',
            quantity: '1.000',
            price: '100.00',
            total: '100.00',
          },
        ],
        adjustments: [],
        chunk_summary: {
          chunk_count: 2,
          boundary_duplicates_removed: 1,
          strategy: 'page_chunks',
        },
      },
      parse_error: null,
      ticket_id: null,
    });

    const run = async (overrides?: Record<string, unknown>) => {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const manager = {
        query: jest.fn(async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('SELECT id, status, parse_result')) {
            return [makeMismatchedJob()];
          }
          return [];
        }),
      };
      const database = {
        transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
          cb(manager),
        ),
      } as unknown as DataSource;
      const vendorMemory = {
        applyRuleToDocument: jest.fn().mockResolvedValue({
          matched: true,
          appliedFields: ['review_status'],
          reviewStatus: 'verified',
          provenancePatch: { vendor_rule_id: 'rule-auto' },
        }),
      };
      const service = new ReceiptUploadsService(database, vendorMemory as any);
      await service.saveToTickets(
        '22222222-2222-4222-8222-222222222222',
        'bookkeeper@example.com',
        overrides as any,
      );
      const insert = queries.find((q) => q.sql.includes('INSERT INTO tickets'));
      return {
        taxes: insert?.params[11],
        perceptions: insert?.params[12],
        reviewStatus: insert?.params[13],
        reviewDecisions: JSON.parse(String(insert?.params[14] ?? '{}')),
        provenance: JSON.parse(String(insert?.params[15] ?? '{}')),
        vendorMemory,
      };
    };

    // 1. Mismatch forces needs_review and blocks vendor-rule auto-approval
    const blocked = await run({ review_status: 'verified' });
    expect(blocked.reviewStatus).toBe('needs_review');
    expect(blocked.vendorMemory.applyRuleToDocument).toHaveBeenCalledWith(
      'bookkeeper@example.com',
      expect.objectContaining({ mathVerified: false }),
      expect.anything(),
    );
    expect(blocked.provenance.math_reconciliation).toMatchObject({
      status: 'mismatch',
      computed_total: 100,
      extracted_total: 500,
      delta: 400,
    });
    expect(blocked.provenance.chunk_summary).toEqual({
      chunk_count: 2,
      boundary_duplicates_removed: 1,
      strategy: 'page_chunks',
    });

    // 2. Explicit override with reason + tax_lines records immutable audit and allows verified
    const overridden = await run({
      review_status: 'verified',
      math_override: { reason: 'Tip', note: 'Service tip' },
      tax_lines: [
        { label: 'IVA 21%', category: 'tax', rate: 21, amount: 21 },
        {
          label: 'Percepción IIBB CABA',
          category: 'perception',
          rate: 3,
          amount: 3,
        },
        {
          label: 'Percepción IIBB PBA',
          category: 'perception',
          rate: 2,
          amount: 2,
        },
      ],
    });
    expect(overridden.reviewStatus).toBe('verified');
    expect(overridden.taxes).toBe(21);
    expect(overridden.perceptions).toBe(5);
    expect(overridden.provenance.math_reconciliation).toMatchObject({
      status: 'overridden',
      override: expect.objectContaining({
        reason: 'Tip',
        note: 'Service tip',
        overridden_by: 'bookkeeper@example.com',
      }),
    });
    expect(overridden.provenance.tax_lines).toHaveLength(3);
    expect(overridden.reviewDecisions.audit_events).toEqual([
      expect.objectContaining({
        type: 'math_override',
        user_id: 'bookkeeper@example.com',
        reason: 'Tip',
      }),
    ]);
  });
});

describe('resolveDuplicate replace action (#72)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('replaces an unfiled duplicate upload atomically and cleans up superseded S3 objects', async () => {
    const incomingId = '11111111-1111-4111-8111-111111111111';
    const oldUploadId = '22222222-2222-4222-8222-222222222222';
    const send = jest.fn().mockResolvedValue({});
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);

    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (
          sql.includes(
            'FROM receipt_uploads WHERE id = $1 AND user_email = $2 FOR UPDATE',
          )
        ) {
          return [
            {
              id: incomingId,
              status: 'awaiting_parser',
              content_type: 'image/jpeg',
              parse_result: null,
              parse_error: null,
              ticket_id: null,
              duplicate_of_upload_id: oldUploadId,
              duplicate_of_ticket_id: null,
              duplicate_reason: 'perceptual_hash',
              duplicate_distance: 2,
              duplicate_resolution: 'pending',
            },
          ];
        }
        if (
          sql.includes('SELECT id, bucket, object_key, parse_result, ticket_id')
        ) {
          return [
            {
              id: oldUploadId,
              bucket: 'uploads',
              object_key: 'receipts/old.pdf',
              parse_result: { page_count: 2 },
              ticket_id: null,
            },
          ];
        }
        if (
          sql.includes('FROM receipt_uploads WHERE id = $1 AND user_email = $2')
        ) {
          return [
            {
              id: incomingId,
              status: 'awaiting_parser',
              content_type: 'image/jpeg',
              parse_result: null,
              parse_error: null,
              ticket_id: null,
              duplicate_of_upload_id: oldUploadId,
              duplicate_of_ticket_id: null,
              duplicate_reason: 'perceptual_hash',
              duplicate_distance: 2,
              duplicate_resolution: 'replaced',
            },
          ];
        }
        return [];
      }),
    };
    const db = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
        cb(manager),
      ),
    } as unknown as DataSource;

    const service = new ReceiptUploadsService(db);
    const res = await service.resolveDuplicate(
      incomingId,
      'owner@example.com',
      'replace',
    );
    expect(res.duplicate_resolution).toBe('replaced');

    const discardOld = queries.find(
      (q) =>
        q.sql.includes("duplicate_resolution = 'discarded'") &&
        q.params[0] === oldUploadId,
    );
    expect(discardOld).toBeDefined();
    expect(discardOld?.params[1]).toBe('owner@example.com');

    const markIncoming = queries.find(
      (q) =>
        q.sql.includes("duplicate_resolution = 'replaced'") &&
        q.params[0] === incomingId,
    );
    expect(markIncoming?.sql).toContain('parse_available_at = now()');

    expect(send.mock.calls.map((c) => c[0].input.Key)).toEqual([
      'receipts/old.pdf',
      'receipts/old.pdf.display.webp',
      'receipts/old.pdf.processed.jpg',
      'receipts/old.pdf.page-2.jpg',
    ]);
  });

  it('replaces a saved ticket while preserving replaced_history audit metadata and unlinking previous upload', async () => {
    const incomingId = '11111111-1111-4111-8111-111111111111';
    const oldUploadId = '22222222-2222-4222-8222-222222222222';
    const ticketId = '33333333-3333-4333-8333-333333333333';

    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (
          sql.includes(
            'FROM receipt_uploads WHERE id = $1 AND user_email = $2 FOR UPDATE',
          )
        ) {
          return [
            {
              id: incomingId,
              status: 'saved',
              content_type: 'image/jpeg',
              parse_result: {
                tickets: [
                  {
                    supermarket: 'Disco',
                    address: 'Av. New 123',
                    date: '2026-12-20',
                    payment_method: 'Visa',
                    total_amount: '150.00',
                    currency: 'ARS',
                    tax_id: '30500010084',
                    category: 'Groceries',
                  },
                ],
                items: [
                  { name: 'LECHE', quantity: '1', price: '150', total: '150' },
                ],
                adjustments: [],
              },
              parse_error: null,
              ticket_id: null,
              duplicate_of_upload_id: oldUploadId,
              duplicate_of_ticket_id: ticketId,
              duplicate_reason: 'composite_key',
              duplicate_distance: null,
              duplicate_resolution: 'pending',
            },
          ];
        }
        if (
          sql.includes('SELECT id, bucket, object_key, parse_result, ticket_id')
        ) {
          return [
            {
              id: oldUploadId,
              bucket: 'uploads',
              object_key: 'receipts/old.jpg',
              parse_result: null,
              ticket_id: ticketId,
            },
          ];
        }
        if (sql.includes('FROM tickets') && sql.includes('FOR UPDATE')) {
          return [
            {
              id: ticketId,
              supermarket: 'DISCO',
              date: '2026-12-20',
              total_amount: '150.00',
              currency: 'ARS',
              tax_id: '',
              category: '',
              receipt_upload_id: oldUploadId,
              provenance: { source: 'receipt_upload' },
              review_decisions: {},
            },
          ];
        }
        if (
          sql.includes('FROM receipt_uploads WHERE id = $1 AND user_email = $2')
        ) {
          return [
            {
              id: incomingId,
              status: 'saved',
              content_type: 'image/jpeg',
              parse_result: null,
              parse_error: null,
              ticket_id: ticketId,
              duplicate_of_upload_id: oldUploadId,
              duplicate_of_ticket_id: ticketId,
              duplicate_reason: 'composite_key',
              duplicate_distance: null,
              duplicate_resolution: 'replaced',
            },
          ];
        }
        return [];
      }),
    };
    const db = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
        cb(manager),
      ),
    } as unknown as DataSource;

    const service = new ReceiptUploadsService(db);
    const res = await service.resolveDuplicate(
      incomingId,
      'owner@example.com',
      'replace',
    );
    expect(res.ticket_id).toBe(ticketId);
    expect(res.duplicate_resolution).toBe('replaced');

    const updateTicket = queries.find((q) => q.sql.includes('UPDATE tickets'));
    expect(updateTicket).toBeDefined();
    const prov = JSON.parse(String(updateTicket?.params[14] ?? '{}'));
    expect(prov.replaced_history).toHaveLength(1);
    expect(prov.replaced_history[0].previous_upload_id).toBe(oldUploadId);

    const unlinkOld = queries.find(
      (q) =>
        q.sql.includes('SET ticket_id = NULL') && q.params[0] === oldUploadId,
    );
    expect(unlinkOld).toBeDefined();
  });

  it('rejects replacing a saved ticket when incoming upload is not parsed, and validates missing targets', async () => {
    const incomingId = '11111111-1111-4111-8111-111111111111';
    const ticketId = '33333333-3333-4333-8333-333333333333';

    const unparsedManager = {
      query: jest.fn().mockResolvedValueOnce([
        {
          id: incomingId,
          status: 'awaiting_parser',
          parse_result: null,
          ticket_id: null,
          duplicate_of_upload_id: null,
          duplicate_of_ticket_id: ticketId,
        },
      ]),
    };
    const db1 = {
      transaction: jest.fn((cb: any) => cb(unparsedManager)),
    } as unknown as DataSource;
    await expect(
      new ReceiptUploadsService(db1).resolveDuplicate(
        incomingId,
        'owner@example.com',
        'replace',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    const missingManager = {
      query: jest.fn().mockResolvedValueOnce([]),
    };
    const db2 = {
      transaction: jest.fn((cb: any) => cb(missingManager)),
    } as unknown as DataSource;
    await expect(
      new ReceiptUploadsService(db2).resolveDuplicate(
        incomingId,
        'other@example.com',
        'replace',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    const noTargetManager = {
      query: jest.fn().mockResolvedValueOnce([
        {
          id: incomingId,
          status: 'saved',
          parse_result: null,
          ticket_id: null,
          duplicate_of_upload_id: null,
          duplicate_of_ticket_id: null,
        },
      ]),
    };
    const db3 = {
      transaction: jest.fn((cb: any) => cb(noTargetManager)),
    } as unknown as DataSource;
    await expect(
      new ReceiptUploadsService(db3).resolveDuplicate(
        incomingId,
        'owner@example.com',
        'replace',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
