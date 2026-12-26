import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import sharp from 'sharp';
import type { DataSource } from 'typeorm';
import {
  computePerceptualHash,
  computeSha256,
  DedupGuardService,
  findTier1Duplicate,
  findTier2Duplicate,
  hammingDistanceHex,
  normalizeAmountCents,
  normalizeCurrency,
  normalizePurchaseDateDay,
  normalizeVendorName,
} from './dedup-guard.service';
import { ReceiptUploadsController } from './receipt-uploads.controller';
import { ReceiptUploadsService } from './receipt-uploads.service';
import * as storage from './receipt-storage';

async function makeSyntheticReceiptPng(variant: 'receiptA' | 'receiptB') {
  const width = 180;
  const height = 240;
  const raw = Buffer.alloc(width * height * 3, 245);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      let dark = false;
      if (variant === 'receiptA') {
        // Horizontal header block + left-weighted item stripes + bottom-right total
        if (y >= 15 && y <= 40 && x >= 30 && x <= 150) dark = true;
        if (y >= 70 && y <= 160 && y % 20 < 8 && x >= 15 && x <= 110)
          dark = true;
        if (y >= 190 && y <= 215 && x >= 95 && x <= 165) dark = true;
      } else {
        // Visually distinct pattern: diagonal gradient & opposite-side blocks
        if (y >= 20 && y <= 100 && x >= 100 && x <= 170) dark = true;
        if (y >= 120 && y <= 220 && x >= 10 && x <= 80) dark = true;
        if ((x + y) % 35 < 6) dark = true;
      }
      if (dark) {
        raw[idx] = 25;
        raw[idx + 1] = 25;
        raw[idx + 2] = 25;
      }
    }
  }

  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

describe('DedupGuardService & hashing utilities', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('computes identical dHash for exact image, low Hamming distance for JPEG recompression, and high distance for distinct receipt', async () => {
    const pngA = await makeSyntheticReceiptPng('receiptA');
    const jpegARecompressed = await sharp(pngA)
      .jpeg({ quality: 55 })
      .toBuffer();
    const pngB = await makeSyntheticReceiptPng('receiptB');

    expect(computeSha256(pngA)).not.toBe(computeSha256(jpegARecompressed));

    const hashA = await computePerceptualHash('image/png', pngA);
    const hashARecompressed = await computePerceptualHash(
      'image/jpeg',
      jpegARecompressed,
    );
    const hashB = await computePerceptualHash('image/png', pngB);

    expect(hashA).toMatch(/^[0-9a-f]{16}$/);
    expect(hashARecompressed).toMatch(/^[0-9a-f]{16}$/);
    expect(hashB).toMatch(/^[0-9a-f]{16}$/);

    expect(hammingDistanceHex(hashA!, hashA!)).toBe(0);
    expect(hammingDistanceHex(hashA!, hashARecompressed!)).toBeLessThanOrEqual(
      6,
    );
    expect(hammingDistanceHex(hashA!, hashB!)).toBeGreaterThan(6);
  });

  it('falls back gracefully to null perceptual hash when PDF rasterization fails', async () => {
    const invalidPdf = Buffer.from('%PDF-1.4\nnot-a-valid-pdf\n%%EOF\n');
    const hash = await computePerceptualHash('application/pdf', invalidPdf);
    expect(hash).toBeNull();
  });

  it('normalizes vendor names, dates, amounts, and currencies consistently', () => {
    expect(normalizeVendorName('Disco S.A.')).toBe(
      normalizeVendorName('DISCO'),
    );
    expect(normalizeVendorName('  Café Martínez  ')).toBe('cafe martinez');
    expect(normalizePurchaseDateDay('2026-12-10 14:30:00')).toBe('2026-12-10');
    expect(normalizePurchaseDateDay('2026-12-10T23:59:59Z')).toBe('2026-12-10');
    expect(normalizePurchaseDateDay('10/12/2026')).toBe('2026-12-10');
    expect(normalizeCurrency(' usd ')).toBe('USD');
    expect(normalizeCurrency(undefined)).toBe('ARS');
    expect(normalizeAmountCents('2300.50')).toBe(230050);
  });

  it('Tier 1 detects exact sha256 match and scopes strictly to user_email while excluding failed/discarded', async () => {
    const query = jest.fn().mockResolvedValueOnce([
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ticket_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    ]);
    const match = await findTier1Duplicate(
      { query },
      {
        userEmail: 'tenant-a@example.com',
        excludeUploadId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        sha256Hash: 'abc123',
        perceptualHash: '0000000000000000',
      },
    );

    expect(match).toEqual({
      duplicate_of_upload_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      duplicate_of_ticket_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      duplicate_reason: 'exact_hash',
      duplicate_distance: 0,
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('user_email = $1');
    expect(query.mock.calls[0][0]).toContain(
      "status NOT IN ('uploading', 'failed')",
    );
    expect(query.mock.calls[0][0]).toContain(
      "COALESCE(duplicate_resolution, '') <> 'discarded'",
    );
    expect(query.mock.calls[0][1]).toEqual([
      'tenant-a@example.com',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'abc123',
    ]);
  });

  it('Tier 1 detects perceptual dHash match within Hamming threshold and ignores distant hashes', async () => {
    const query = jest
      .fn()
      // Exact sha256 miss
      .mockResolvedValueOnce([])
      // Perceptual hash candidates
      .mockResolvedValueOnce([
        {
          id: '11111111-1111-4111-8111-111111111111',
          ticket_id: null,
          perceptual_hash: 'ffffffffffffffff', // distance 64 from 0000...
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          ticket_id: '33333333-3333-4333-8333-333333333333',
          perceptual_hash: '0000000000000007', // 3 bits different from 0000...
        },
      ]);

    const match = await findTier1Duplicate(
      { query },
      {
        userEmail: 'tenant-a@example.com',
        excludeUploadId: '44444444-4444-4444-8444-444444444444',
        sha256Hash: 'different-sha',
        perceptualHash: '0000000000000000',
        maxHammingDistance: 6,
      },
    );

    expect(match).toEqual({
      duplicate_of_upload_id: '22222222-2222-4222-8222-222222222222',
      duplicate_of_ticket_id: '33333333-3333-4333-8333-333333333333',
      duplicate_reason: 'perceptual_hash',
      duplicate_distance: 3,
    });
  });

  it('Tier 2 matches normalized (vendor + date + total + currency) and rejects different date or currency', async () => {
    const query = jest.fn(async (_sql: string, params: unknown[]) => {
      const [email, currency, amountCents] = params;
      if (
        email === 'tenant-a@example.com' &&
        currency === 'ARS' &&
        amountCents === 230000
      ) {
        return [
          {
            id: '99999999-9999-4999-8999-999999999999',
            supermarket: 'DISCO',
            date: '2026-12-10 10:15:00',
            total_amount: '2300.00',
            currency: 'ARS',
            receipt_upload_id: '88888888-8888-4888-8888-888888888888',
          },
        ];
      }
      return [];
    });

    // Matching vendor + date day + total + currency
    const match = await findTier2Duplicate(
      { query },
      {
        userEmail: 'tenant-a@example.com',
        excludeUploadId: '11111111-1111-4111-8111-111111111111',
        vendorName: 'Disco S.A.',
        purchaseDate: '2026-12-10T18:00:00Z',
        totalAmount: 2300,
        currency: 'ars',
      },
    );
    expect(match).toEqual({
      duplicate_of_upload_id: '88888888-8888-4888-8888-888888888888',
      duplicate_of_ticket_id: '99999999-9999-4999-8999-999999999999',
      duplicate_reason: 'composite_key',
      duplicate_distance: null,
    });

    // Different date -> no match
    await expect(
      findTier2Duplicate(
        { query },
        {
          userEmail: 'tenant-a@example.com',
          excludeUploadId: '11111111-1111-4111-8111-111111111111',
          vendorName: 'Disco',
          purchaseDate: '2026-12-11 10:15:00',
          totalAmount: 2300,
          currency: 'ARS',
        },
      ),
    ).resolves.toBeNull();

    // Different currency -> no match
    await expect(
      findTier2Duplicate(
        { query },
        {
          userEmail: 'tenant-a@example.com',
          excludeUploadId: '11111111-1111-4111-8111-111111111111',
          vendorName: 'Disco',
          purchaseDate: '2026-12-10 10:15:00',
          totalAmount: 2300,
          currency: 'USD',
        },
      ),
    ).resolves.toBeNull();

    // Different tenant -> no match
    await expect(
      findTier2Duplicate(
        { query },
        {
          userEmail: 'tenant-b@example.com',
          excludeUploadId: '11111111-1111-4111-8111-111111111111',
          vendorName: 'Disco',
          purchaseDate: '2026-12-10 10:15:00',
          totalAmount: 2300,
          currency: 'ARS',
        },
      ),
    ).resolves.toBeNull();
  });

  it('flags pre-OCR duplicates in ReceiptUploadsService.upload and allows force=true bypass', async () => {
    const pngBytes = await makeSyntheticReceiptPng('receiptA');
    const id = '11111111-1111-4111-8111-111111111111';
    const existingId = '22222222-2222-4222-8222-222222222222';
    const send = jest.fn().mockResolvedValue({});
    const client = { send, destroy: jest.fn() } as unknown as ReturnType<
      typeof storage.createReceiptStorage
    >;
    jest.spyOn(storage, 'createReceiptStorage').mockReturnValue(client);

    const updates: Array<{ sql: string; params: unknown[] }> = [];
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
            content_type: 'image/png',
            parse_result: null,
            parse_error: null,
            ticket_id: null,
            checksum: insertedChecksum,
            bucket: 'uploads',
            object_key: `receipts/${id}.png`,
          },
        ];
      }
      if (sql.includes('UPDATE receipt_uploads')) {
        updates.push({ sql, params });
        return [];
      }
      return [
        {
          id,
          status: 'awaiting_parser',
          content_type: 'image/png',
          parse_result: null,
          parse_error: null,
          ticket_id: null,
          duplicate_of_upload_id: existingId,
          duplicate_of_ticket_id: null,
          duplicate_reason: 'exact_hash',
          duplicate_distance: 0,
          duplicate_resolution: 'pending',
        },
      ];
    });

    const dedupGuard = new DedupGuardService({
      query,
    } as unknown as DataSource);
    jest.spyOn(dedupGuard, 'checkTier1').mockResolvedValue({
      duplicate_of_upload_id: existingId,
      duplicate_of_ticket_id: null,
      duplicate_reason: 'exact_hash',
      duplicate_distance: 0,
    });

    const service = new ReceiptUploadsService(
      { query } as unknown as DataSource,
      undefined,
      dedupGuard,
    );

    const flagged = await service.upload(id, pngBytes, 'owner@example.com');
    expect(flagged).toMatchObject({
      id,
      duplicate_of_upload_id: existingId,
      duplicate_reason: 'exact_hash',
      duplicate_resolution: 'pending',
    });
    expect(updates[0].sql).toContain("duplicate_resolution = 'pending'");

    // force=true skips Tier 1 check
    updates.length = 0;
    const checkTier1Spy = jest.spyOn(dedupGuard, 'checkTier1');
    checkTier1Spy.mockClear();
    await service.upload(id, pngBytes, 'owner@example.com', { force: true });
    expect(checkTier1Spy).not.toHaveBeenCalled();
    expect(updates[0].sql).not.toContain("duplicate_resolution = 'pending'");
  });

  it('supports keep_both and discard resolution transitions and rejects invalid actions', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let currentResolution: string | null = 'pending';

    const query = jest.fn(async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("SET duplicate_resolution = 'kept_both'")) {
        currentResolution = 'kept_both';
        return [];
      }
      if (sql.includes("SET duplicate_resolution = 'discarded'")) {
        currentResolution = 'discarded';
        return [];
      }
      return [
        {
          id,
          status: 'awaiting_parser',
          content_type: 'image/png',
          parse_result: null,
          parse_error: null,
          ticket_id: null,
          duplicate_of_upload_id: '22222222-2222-4222-8222-222222222222',
          duplicate_of_ticket_id: null,
          duplicate_reason: 'perceptual_hash',
          duplicate_distance: 2,
          duplicate_resolution: currentResolution,
        },
      ];
    });

    const service = new ReceiptUploadsService({
      query,
    } as unknown as DataSource);

    const kept = await service.resolveDuplicate(
      id,
      'owner@example.com',
      'keep_both',
    );
    expect(kept.duplicate_resolution).toBe('kept_both');
    expect(
      queries.some(
        (q) =>
          q.sql.includes("duplicate_resolution = 'kept_both'") &&
          q.sql.includes('parse_available_at = now()'),
      ),
    ).toBe(true);

    const discarded = await service.resolveDuplicate(
      id,
      'owner@example.com',
      'discard',
    );
    expect(discarded.duplicate_resolution).toBe('discarded');
    expect(
      queries.some((q) => q.sql.includes("duplicate_resolution = 'discarded'")),
    ).toBe(true);

    // Controller validation
    const controller = new ReceiptUploadsController(service);
    const req = { user: { username: 'owner@example.com' } };
    await expect(
      controller.resolveDuplicate(req, 'bad-id', { action: 'keep_both' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.resolveDuplicate(req, id, { action: 'invalid_action' as any }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks saving discarded duplicates and forces needs_review on Tier 2 composite-key collision', async () => {
    const id = '11111111-1111-4111-8111-111111111111';

    // 1. Discarded upload cannot be saved
    const discardedManager = {
      query: jest.fn().mockResolvedValue([
        {
          id,
          status: 'saved',
          parse_result: {
            tickets: [{ supermarket: 'DISCO', total_amount: '100' }],
          },
          parse_error: null,
          ticket_id: null,
          duplicate_resolution: 'discarded',
        },
      ]),
    };
    const discardedService = new ReceiptUploadsService({
      transaction: jest.fn((cb: any) => cb(discardedManager)),
    } as unknown as DataSource);
    await expect(
      discardedService.saveToTickets(id, 'owner@example.com'),
    ).rejects.toBeInstanceOf(ConflictException);

    // 2. Tier 2 composite-key collision forces needs_review even if vendor rule would auto-verify
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT id, status, parse_result')) {
          return [
            {
              id,
              status: 'saved',
              parse_result: {
                tickets: [
                  {
                    supermarket: 'DISCO',
                    address: 'Av. Demo 123',
                    date: '2026-12-10 12:00:00',
                    payment_method: 'Visa',
                    total_amount: '100.00',
                    currency: 'ARS',
                  },
                ],
                items: [
                  { name: 'LECHE', quantity: '1', price: '100', total: '100' },
                ],
                adjustments: [],
              },
              parse_error: null,
              ticket_id: null,
              duplicate_reason: null,
              duplicate_resolution: null,
            },
          ];
        }
        return [];
      }),
    };
    const db = {
      transaction: jest.fn((cb: any) => cb(manager)),
    } as unknown as DataSource;
    const vendorMemory = {
      applyRuleToDocument: jest.fn().mockResolvedValue({
        matched: true,
        appliedFields: ['review_status'],
        reviewStatus: 'verified',
        provenancePatch: { vendor_rule_id: 'rule-1' },
      }),
    };
    const dedupGuard = {
      checkTier2: jest.fn().mockResolvedValue({
        duplicate_of_upload_id: '22222222-2222-4222-8222-222222222222',
        duplicate_of_ticket_id: '33333333-3333-4333-8333-333333333333',
        duplicate_reason: 'composite_key',
        duplicate_distance: null,
      }),
    };

    const service = new ReceiptUploadsService(
      db,
      vendorMemory as any,
      dedupGuard as any,
    );
    await service.saveToTickets(id, 'owner@example.com');

    const insert = queries.find((q) => q.sql.includes('INSERT INTO tickets'));
    expect(insert?.params[13]).toBe('needs_review');
    const provenance = JSON.parse(String(insert?.params[15] ?? '{}'));
    expect(provenance).toMatchObject({
      duplicate_reason: 'composite_key',
      duplicate_of_ticket_id: '33333333-3333-4333-8333-333333333333',
      duplicate_resolution: 'pending',
    });
  });
});
