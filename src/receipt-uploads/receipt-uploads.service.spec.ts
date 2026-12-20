import { ConflictException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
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
      expect.stringContaining('ORDER BY created_at DESC, id DESC LIMIT 100'),
      ['owner@example.com'],
    );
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

  it('writes and reads the worker JPEG separately and handles older uploads', async () => {
    const job = { bucket: 'private', object_key: 'receipts/id.png' };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Body: { transformToByteArray: async () => jpeg },
      })
      .mockRejectedValueOnce({ name: 'NoSuchKey' });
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
    await expect(service.preview('id', 'owner@example.com')).resolves.toEqual(
      jpeg,
    );
    expect(send.mock.calls[1][0].input.Key).toBe(
      'receipts/id.png.processed.jpg',
    );
    await expect(
      service.preview('id', 'owner@example.com'),
    ).resolves.toBeNull();
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    send.mockResolvedValueOnce({
      Body: { transformToByteArray: async () => png },
    });
    await expect(service.original('id', 'owner@example.com')).resolves.toEqual({
      bytes: png,
      type: 'image/png',
    });
    expect(send.mock.calls[3][0].input.Key).toBe(job.object_key);
    expect(client.destroy).toHaveBeenCalledTimes(3);
  });
});

describe('ReceiptUploadsService', () => {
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
});
