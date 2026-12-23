jest.mock('typeorm', () => ({
  ...jest.requireActual('typeorm'),
  ObjectId: jest.fn().mockImplementation((id) => id),
}));

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Discount, Ticket, TicketItem } from './entities/ticket.entity';
import { TicketsService } from './tickets.service';

describe('TicketsService', () => {
  let service: TicketsService;
  let mockRepository: Record<string, jest.Mock>;
  let mockManager: { query: jest.Mock };
  let mockDataSource: { query: jest.Mock; transaction: jest.Mock };

  beforeEach(async () => {
    mockRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      remove: jest.fn(),
      findAndCount: jest.fn(),
    };
    mockManager = {
      query: jest.fn(),
    };
    mockDataSource = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(async (cb) => cb(mockManager)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TicketsService,
        {
          provide: getRepositoryToken(Ticket),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(Discount),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(TicketItem),
          useValue: mockRepository,
        },
        {
          provide: DataSource,
          useValue: mockDataSource,
        },
      ],
    }).compile();

    service = module.get<TicketsService>(TicketsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should return all tickets for a user', async () => {
    const user = 'luissimosaarg@gmail.com';
    const mockTicket = {
      id: '11111111-1111-4111-8111-111111111111',
      created_at: new Date('2024-02-02T22:27:08.151Z'),
      date: '2024-02-02',
      currency: 'ARS',
      total_amount: 100,
    };

    mockRepository.findAndCount.mockResolvedValueOnce([[mockTicket], 32]);
    mockRepository.find.mockResolvedValue([]);

    const result = await service.findAll(user, 1, 10);

    expect(mockRepository.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ order: { date: 'DESC', id: 'DESC' } }),
    );
    expect(result).toMatchObject({
      total: 32,
      page: 1,
      limit: 10,
      tickets: [
        expect.objectContaining({
          id: mockTicket.id,
          currency: 'ARS',
          ticket_items: [],
          discount: { desc_items: [], desc_total: 0 },
        }),
      ],
    });
  });

  it('should return one ticket with original_extraction and omit user_email', async () => {
    const user = 'luissimosaarg@gmail.com';
    const id = 'c755548e-c622-4f09-8446-80af4a4cdf54';
    const uploadId = '22222222-2222-4222-8222-222222222222';
    const ticket = Object.assign(new Ticket(), {
      id,
      user_email: user,
      receipt_upload_id: uploadId,
      currency: 'USD',
      total_amount: 42.5,
      taxes: 2.5,
      perceptions: 0,
      review_status: 'verified',
    });

    mockRepository.findOne.mockResolvedValue(ticket);
    mockRepository.find.mockResolvedValue([]);
    mockDataSource.query.mockResolvedValueOnce([
      { parse_result: { tickets: [{ supermarket: 'RAW' }], items: [] } },
    ]);

    const result = await service.findOne(id, user);

    expect(result).toMatchObject({
      id,
      currency: 'USD',
      taxes: 2.5,
      review_status: 'verified',
      receipt_upload_id: uploadId,
      original_extraction: { tickets: [{ supermarket: 'RAW' }], items: [] },
    });
    expect(result).not.toHaveProperty('user_email');
    expect(result).not.toHaveProperty('last_idempotency_key');
  });

  it('should update a ticket transactionally and honor idempotency keys', async () => {
    const user = 'owner@example.com';
    const id = 'c755548e-c622-4f09-8446-80af4a4cdf54';

    mockManager.query.mockResolvedValueOnce([
      {
        id,
        supermarket: 'COTO',
        address: 'Av 1',
        date: '2026-01-01',
        payment_method: 'Card',
        tax_id: '',
        currency: 'ARS',
        category: '',
        total_amount: 100,
        taxes: 0,
        perceptions: 0,
        review_status: 'needs_review',
        review_decisions: {},
        provenance: {},
        last_idempotency_key: 'same-key',
        revision: 2,
      },
    ]);
    mockRepository.findOne.mockResolvedValue(
      Object.assign(new Ticket(), { id, user_email: user, revision: 2 }),
    );
    mockRepository.find.mockResolvedValue([]);

    const idempotentResult = await service.update(
      id,
      user,
      { supermarket: 'CHANGED' },
      'same-key',
    );
    expect(mockManager.query).toHaveBeenCalledTimes(1);
    expect(idempotentResult?.revision).toBe(2);

    mockManager.query.mockReset();
    mockManager.query
      .mockResolvedValueOnce([
        {
          id,
          supermarket: 'COTO',
          address: 'Av 1',
          date: '2026-01-01',
          payment_method: 'Card',
          tax_id: '',
          currency: 'ARS',
          category: '',
          total_amount: 100,
          taxes: 0,
          perceptions: 0,
          review_status: 'needs_review',
          review_decisions: {},
          provenance: {},
          last_idempotency_key: 'old-key',
          revision: 2,
        },
      ])
      .mockResolvedValue([]);

    await service.update(
      id,
      user,
      {
        supermarket: 'Disco',
        currency: 'USD',
        category: 'Groceries',
        review_status: 'verified',
        ticket_items: [{ name: 'Milk', quantity: 2, price: 5, total: 10 }],
        discounts: [{ desc_name: 'Promo', desc_amount: 1 }],
      },
      'new-key',
    );

    expect(mockManager.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE tickets'),
      expect.arrayContaining([
        id,
        'Disco',
        'USD',
        'Groceries',
        'verified',
        'new-key',
      ]),
    );
    expect(mockManager.query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM ticket_items'),
      [id],
    );
    expect(mockManager.query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM discounts'),
      [id],
    );
  });

  it('should filter, sort with id tie-breaker, clamp limit, and return source-scoped summary with by_source', async () => {
    const user = 'owner@example.com';
    const mockTicket = {
      id: '11111111-1111-4111-8111-111111111111',
      created_at: new Date('2026-12-10T10:00:00.000Z'),
      date: '2026-12-10',
      supermarket: 'DISCO',
      currency: 'USD',
      total_amount: 55,
      review_status: 'needs_review',
    };

    mockDataSource.query
      .mockResolvedValueOnce([mockTicket])
      .mockResolvedValueOnce([{ total: 15 }])
      .mockResolvedValueOnce([
        {
          total_all: 40,
          needs_review_count: 15,
          verified_count: 25,
          touchless_count: 20,
          synced_this_month: 8,
          photo_total: 40,
          photo_needs_review_count: 15,
          photo_verified_count: 25,
          photo_touchless_count: 20,
          ticket_total: 99,
          ticket_needs_review_count: 99,
          ticket_verified_count: 0,
          ticket_touchless_count: 0,
        },
      ])
      .mockResolvedValueOnce([{ currency: 'ARS' }, { currency: 'USD' }]);
    mockRepository.find.mockResolvedValue([]);

    const result = await service.findAll(user, 2, 500, {
      q: 'disco',
      status: 'needs_review',
      source: 'photo',
      currency: 'usd',
      sort: 'total_desc',
    });

    const [selectSql, selectParams] = mockDataSource.query.mock.calls[0];
    expect(selectSql).toContain(
      'ORDER BY t.total_amount DESC, t.date DESC, t.id DESC',
    );
    expect(selectSql).toContain("t.review_status = 'needs_review'");
    expect(selectSql).toContain('receipt_upload_id IS NOT NULL');
    expect(selectSql).toContain('t.supermarket ILIKE');
    expect(selectParams).toEqual([user, 'USD', '%disco%', 100, 100]);

    const [summarySql] = mockDataSource.query.mock.calls[2];
    expect(summarySql).toContain('photo_total');
    expect(summarySql).toContain('ticket_total');
    expect(summarySql).toContain(
      "FILTER (WHERE (receipt_upload_id IS NOT NULL OR og_ticket_url LIKE 'receipt-upload:%'))::int AS total_all",
    );

    expect(result).toMatchObject({
      total: 15,
      page: 2,
      limit: 100,
      hasNextPage: false,
      summary: {
        total_all: 40,
        needs_review_count: 15,
        verified_count: 25,
        touchless_count: 20,
        synced_this_month: 8,
        currencies: ['ARS', 'USD'],
        by_source: {
          photo: {
            total: 40,
            needs_review_count: 15,
            verified_count: 25,
            touchless_count: 20,
          },
          ticket: {
            total: 99,
            needs_review_count: 99,
            verified_count: 0,
            touchless_count: 0,
          },
        },
      },
    });
  });

  it('should bulk-review tickets by source or ids and reject invalid payloads', async () => {
    const user = 'owner@example.com';

    await expect(
      service.bulkReview(user, { review_status: 'invalid', source: 'ticket' }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.bulkReview(user, { review_status: 'verified' }),
    ).rejects.toThrow(BadRequestException);

    mockManager.query.mockResolvedValueOnce([{ id: 't1' }, { id: 't2' }]);
    const bySource = await service.bulkReview(user, {
      review_status: 'verified',
      source: 'ticket',
    });
    expect(bySource).toEqual({ updated: 2 });
    const [sql1, params1] = mockManager.query.mock.calls[0];
    expect(sql1).toContain('UPDATE tickets');
    expect(sql1).toContain('receipt_upload_id IS NULL');
    expect(params1[0]).toBe(user);
    expect(params1[1]).toBe('verified');

    mockManager.query.mockResolvedValueOnce([{ id: 't3' }]);
    const byIds = await service.bulkReview(user, {
      review_status: 'needs_review',
      ids: ['11111111-1111-4111-8111-111111111111'],
    });
    expect(byIds).toEqual({ updated: 1 });
    const [sql2, params2] = mockManager.query.mock.calls[1];
    expect(sql2).toContain('id = ANY($4::uuid[])');
    expect(params2[3]).toEqual(['11111111-1111-4111-8111-111111111111']);
  });

  it('should return status 204 when no tickets are found', async () => {
    mockRepository.findAndCount.mockResolvedValueOnce([[], 0]);
    const result = await service.findAll('user@example.com', 1, 10);
    expect(result).toEqual({
      message: 'This user has no tickets yet.',
      status: HttpStatus.NO_CONTENT,
    });
  });

  it('should throw InternalServerErrorException when findAll fails', async () => {
    mockRepository.findAndCount.mockRejectedValueOnce(new Error('DB error'));
    await expect(service.findAll('user@example.com', 1, 10)).rejects.toThrow(
      InternalServerErrorException,
    );
  });

  it('should return null when no ticket is found in findOne', async () => {
    mockRepository.findOne.mockResolvedValue(null);
    expect(await service.findOne('missing', 'user@example.com')).toBeNull();
  });

  it('should remove a ticket for a user', async () => {
    const ticket = new Ticket();
    mockRepository.findOne.mockResolvedValue(ticket);
    mockRepository.remove.mockResolvedValue(ticket);
    expect(await service.remove('id', 'user@example.com')).toEqual(ticket);
  });

  it('should throw NotFoundException when removing a missing ticket', async () => {
    mockRepository.findOne.mockResolvedValue(null);
    await expect(service.remove('id', 'user@example.com')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('enforces needs_review on math mismatch during update and logs audit events on override', async () => {
    const user = 'bookkeeper@example.com';
    const id = 'c755548e-c622-4f09-8446-80af4a4cdf54';

    const existingRow = {
      id,
      supermarket: 'COTO',
      address: 'Av 1',
      date: '2026-12-10',
      payment_method: 'Card',
      tax_id: '30548083156',
      currency: 'ARS',
      category: 'Groceries',
      total_amount: 100,
      taxes: 0,
      perceptions: 0,
      review_status: 'needs_review',
      review_decisions: {},
      provenance: {},
      last_idempotency_key: null,
      revision: 1,
    };

    mockManager.query
      .mockResolvedValueOnce([existingRow])
      .mockResolvedValue([]);
    mockRepository.findOne.mockResolvedValue(
      Object.assign(new Ticket(), {
        ...existingRow,
        user_email: user,
        total_amount: 150,
        review_status: 'needs_review',
      }),
    );
    mockRepository.find.mockResolvedValue([]);

    // 1. Mismatched total without override -> forced to needs_review
    await service.update(id, user, {
      total_amount: 150,
      review_status: 'verified',
      ticket_items: [{ name: 'Milk', quantity: 1, price: 100, total: 100 }],
      discounts: [],
    });

    const updateCall1 = mockManager.query.mock.calls.find(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('UPDATE tickets'),
    );
    expect(updateCall1?.[1][12]).toBe('needs_review');
    expect(
      JSON.parse(String(updateCall1?.[1][14])).math_reconciliation,
    ).toMatchObject({
      status: 'mismatch',
      delta: 50,
    });

    // 2. Explicit override with reason -> records audit event + tax_lines and permits verified
    mockManager.query.mockReset();
    mockManager.query
      .mockResolvedValueOnce([existingRow])
      .mockResolvedValue([]);

    await service.update(id, user, {
      total_amount: 150,
      review_status: 'verified',
      ticket_items: [{ name: 'Milk', quantity: 1, price: 100, total: 100 }],
      discounts: [],
      tax_lines: [
        { label: 'IVA 21%', category: 'tax', rate: 21, amount: 21 },
        {
          label: 'Percepción IIBB CABA',
          category: 'perception',
          rate: 3,
          amount: 3,
        },
      ],
      math_override: { reason: 'Rounding', note: 'Cashier rounding' },
    });

    const updateCall2 = mockManager.query.mock.calls.find(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('UPDATE tickets'),
    );
    expect(updateCall2?.[1][10]).toBe(21);
    expect(updateCall2?.[1][11]).toBe(3);
    expect(updateCall2?.[1][12]).toBe('verified');
    const savedDecisions = JSON.parse(String(updateCall2?.[1][13]));
    const savedProvenance = JSON.parse(String(updateCall2?.[1][14]));
    expect(savedDecisions.math_override).toMatchObject({
      reason: 'Rounding',
      delta_accepted: 26,
      overridden_by: user,
    });
    expect(savedDecisions.audit_events).toHaveLength(1);
    expect(savedProvenance.math_reconciliation.status).toBe('overridden');
    expect(savedProvenance.tax_lines).toHaveLength(2);
  });
});
