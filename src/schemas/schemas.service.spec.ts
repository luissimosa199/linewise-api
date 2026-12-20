import { BadRequestException, NotFoundException } from '@nestjs/common';
import sharp from 'sharp';
import type { DataSource } from 'typeorm';
import {
  canonicalDocumentToReceipt,
  receiptToCanonicalDocument,
  validateCanonicalDocument,
} from './canonical-document.schema';
import {
  assertValidCustomJsonSchema,
  SchemasService,
  validatePayloadAgainstJsonSchema,
  type CustomSchemaRecord,
} from './schemas.service';
import { extractReceipt } from '../receipt-uploads/receipt-extractor';
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  InferenceProvider,
} from '../receipt-uploads/inference-provider';
import type { Receipt } from '../receipt-uploads/receipt-normalization';

const SAMPLE_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'LATAM Fiscal Invoice',
  type: 'object',
  properties: {
    cae_number: { type: 'string' },
    po_reference: { type: 'string' },
    iva_rate: { type: 'number' },
  },
  required: ['cae_number'],
  additionalProperties: false,
};

function createInMemorySchemaDb() {
  const rows: CustomSchemaRecord[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO custom_schemas')) {
      const now = new Date().toISOString();
      const row: CustomSchemaRecord = {
        id: String(params[0]),
        user_email: String(params[1]),
        scope_type: params[2] as CustomSchemaRecord['scope_type'],
        scope_id: (params[3] as string | null) ?? null,
        name: String(params[4]),
        version: 1,
        json_schema: JSON.parse(String(params[5])),
        is_active: true,
        created_at: now,
        updated_at: now,
      };
      rows.push(row);
      return [row];
    }

    if (
      sql.includes('UPDATE custom_schemas') &&
      sql.includes('version = version + 1')
    ) {
      const [id, email, name, scopeType, scopeId, jsonSchema, isActive] =
        params;
      const found = rows.find((r) => r.id === id && r.user_email === email);
      if (!found) return [];
      found.name = String(name);
      found.scope_type = scopeType as CustomSchemaRecord['scope_type'];
      found.scope_id = (scopeId as string | null) ?? null;
      found.json_schema = JSON.parse(String(jsonSchema));
      found.is_active = Boolean(isActive);
      found.version += 1;
      found.updated_at = new Date().toISOString();
      return [{ ...found }];
    }

    if (sql.includes('SET is_active = false')) {
      const [id, email] = params;
      const found = rows.find(
        (r) => r.id === id && r.user_email === email && r.is_active,
      );
      if (!found) return [];
      found.is_active = false;
      return [{ id: found.id }];
    }

    if (sql.includes('CASE scope_type')) {
      const [email, apiKeyId, inboxId] = params as [
        string,
        string | null,
        string | null,
      ];
      const priority = (s: CustomSchemaRecord) =>
        s.scope_type === 'api_key' ? 1 : s.scope_type === 'inbox' ? 2 : 3;
      const matching = rows
        .filter((r) => r.user_email === email && r.is_active)
        .filter(
          (r) =>
            (r.scope_type === 'api_key' &&
              apiKeyId !== null &&
              r.scope_id === apiKeyId) ||
            (r.scope_type === 'inbox' &&
              inboxId !== null &&
              r.scope_id === inboxId) ||
            (r.scope_type === 'tenant' && r.scope_id === null),
        )
        .sort((a, b) => priority(a) - priority(b));
      return matching.slice(0, 1);
    }

    if (sql.includes('WHERE id = $1 AND user_email = $2')) {
      const [id, email] = params;
      const found = rows.find(
        (r) => r.id === id && r.user_email === email && r.is_active,
      );
      return found ? [{ ...found }] : [];
    }

    if (sql.includes('AND scope_type = $2')) {
      const [email, scopeType] = params;
      return rows.filter(
        (r) =>
          r.user_email === email && r.is_active && r.scope_type === scopeType,
      );
    }

    if (sql.includes('WHERE user_email = $1 AND is_active = true')) {
      const [email] = params;
      return rows.filter((r) => r.user_email === email && r.is_active);
    }

    return [];
  });

  return {
    rows,
    database: { query } as unknown as DataSource,
  };
}

describe('CanonicalDocumentSchema', () => {
  it('validates a canonical receipt and round-trips with legacy Receipt shape', () => {
    const receipt: Receipt = {
      tickets: [
        {
          supermarket: 'DISCO',
          address: 'Av. Santa Fe 1000',
          date: '2026-12-10 14:20:00',
          payment_method: 'Visa Débito 4321',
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
    };

    const canonical = receiptToCanonicalDocument(receipt, {
      currency: 'ARS',
      taxId: '30-12345678-9',
      customFields: { cae_number: '74123456789012' },
    });
    const result = validateCanonicalDocument(canonical);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.data.vendor.name).toBe('DISCO');
      expect(result.data.document.currency).toBe('ARS');
      expect(result.data.totals.subtotal).toBe(2500);
      expect(result.data.totals.discounts).toEqual([
        { name: 'DESCUENTO CLUB', amount: 200 },
      ]);
      expect(result.data.totals.total).toBe(2300);
      expect(result.data.custom_fields).toEqual({
        cae_number: '74123456789012',
      });

      const back = canonicalDocumentToReceipt(result.data);
      expect(back.tickets[0].supermarket).toBe('DISCO');
      expect(back.tickets[0].total_amount).toBe('2300.00');
      expect(back.items[0].quantity).toBe('2.000');
      expect(back.adjustments).toEqual([
        { name: 'DESCUENTO CLUB', total: '-200.00' },
      ]);
    }
  });

  it('rejects malformed currency codes and out-of-range confidence scores', () => {
    const result = validateCanonicalDocument({
      vendor: { name: 'COTO', tax_id: null, address: null },
      document: {
        date: '2026-12-10',
        currency: 'ars',
        document_number: null,
        payment_method: null,
      },
      line_items: [
        {
          name: 'Yerba',
          quantity: -1,
          unit_price: 10,
          total: 10,
          confidence: 1.5,
        },
      ],
      totals: {
        subtotal: 10,
        taxes: 0,
        perceptions: 0,
        discounts: [],
        total: 10,
      },
      confidence: { overall: 0.9, fields: {} },
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      const paths = result.errors.map((e) => e.path);
      expect(paths).toContain('document.currency');
      expect(paths).toContain('line_items.0.quantity');
      expect(paths).toContain('line_items.0.confidence');
    }
  });
});

describe('SchemasService', () => {
  it('supports CRUD with strict account isolation and version incrementing', async () => {
    const { database } = createInMemorySchemaDb();
    const service = new SchemasService(database);

    const created = await service.create('alice@example.com', {
      name: 'Fiscal Invoice v1',
      scope_type: 'tenant',
      json_schema: SAMPLE_SCHEMA,
    });
    expect(created.version).toBe(1);
    expect(created.scope_type).toBe('tenant');

    // Account isolation: bob cannot read, update, or delete alice's schema.
    expect(await service.list('bob@example.com')).toEqual([]);
    await expect(
      service.getById(created.id, 'bob@example.com'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.update(created.id, 'bob@example.com', { name: 'Hijacked' }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const updated = await service.update(created.id, 'alice@example.com', {
      name: 'Fiscal Invoice v2',
    });
    expect(updated.version).toBe(2);
    expect(updated.name).toBe('Fiscal Invoice v2');

    const removed = await service.remove(created.id, 'alice@example.com');
    expect(removed).toEqual({ id: created.id, deleted: true });
    expect(await service.list('alice@example.com')).toEqual([]);
  });

  it('resolves schemas with precedence api_key > inbox > tenant > canonical-only', async () => {
    const { database } = createInMemorySchemaDb();
    const service = new SchemasService(database);

    expect(await service.resolveForExtraction('alice@example.com')).toBeNull();

    const tenantSchema = await service.create('alice@example.com', {
      name: 'Tenant Default',
      scope_type: 'tenant',
      json_schema: SAMPLE_SCHEMA,
    });
    const inboxSchema = await service.create('alice@example.com', {
      name: 'Inbox Override',
      scope_type: 'inbox',
      scope_id: 'inbox-ar',
      json_schema: SAMPLE_SCHEMA,
    });
    const apiKeySchema = await service.create('alice@example.com', {
      name: 'API Key Override',
      scope_type: 'api_key',
      scope_id: 'key-prod-1',
      json_schema: SAMPLE_SCHEMA,
    });

    expect((await service.resolveForExtraction('alice@example.com'))?.id).toBe(
      tenantSchema.id,
    );

    expect(
      (
        await service.resolveForExtraction('alice@example.com', {
          inboxId: 'inbox-ar',
        })
      )?.id,
    ).toBe(inboxSchema.id);

    expect(
      (
        await service.resolveForExtraction('alice@example.com', {
          inboxId: 'inbox-ar',
          apiKeyId: 'key-prod-1',
        })
      )?.id,
    ).toBe(apiKeySchema.id);
  });

  it('rejects invalid, overly deep, oversized, or external-$ref JSON Schemas with 400', () => {
    expect(() => assertValidCustomJsonSchema('not-an-object')).toThrow(
      BadRequestException,
    );
    expect(() =>
      assertValidCustomJsonSchema({ type: 'array', items: { type: 'string' } }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertValidCustomJsonSchema({
        type: 'object',
        properties: { bad: { $ref: 'https://evil.example/schema.json' } },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertValidCustomJsonSchema({
        type: 'object',
        properties: { a: { type: 'not-a-valid-type' } },
      }),
    ).toThrow(BadRequestException);

    // Excessive nesting depth (> 8)
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 10; i++) {
      deep = { type: 'object', properties: { child: deep } };
    }
    expect(() => assertValidCustomJsonSchema(deep)).toThrow(
      BadRequestException,
    );

    // Excessive property count (> 100)
    const manyProps: Record<string, unknown> = {};
    for (let i = 0; i < 105; i++) {
      manyProps[`f_${i}`] = { type: 'string' };
    }
    expect(() =>
      assertValidCustomJsonSchema({ type: 'object', properties: manyProps }),
    ).toThrow(BadRequestException);
  });

  it('dry-runs payload validation and returns structured field-level errors', async () => {
    const { database } = createInMemorySchemaDb();
    const service = new SchemasService(database);
    const created = await service.create('alice@example.com', {
      name: 'Fiscal Invoice',
      json_schema: SAMPLE_SCHEMA,
    });

    const ok = await service.validatePayload(created.id, 'alice@example.com', {
      cae_number: '74123456789012',
      iva_rate: 21,
    });
    expect(ok.valid).toBe(true);
    expect(ok.errors).toEqual([]);

    const bad = await service.validatePayload(created.id, 'alice@example.com', {
      iva_rate: 'twenty-one',
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(['cae_number', 'iva_rate']),
    );
  });
});

describe('extractReceipt with custom schemas', () => {
  it('passes active custom schema into extraction and flags needs_review on mismatch without stripping data', async () => {
    const calls: ChatCompletionRequest[] = [];
    const mockProvider: InferenceProvider = {
      name: 'mock-cloud',
      baseUrl: 'https://openrouter.ai/api/v1',
      async chatCompletion(
        request: ChatCompletionRequest,
      ): Promise<ChatCompletionResult> {
        calls.push(request);
        return {
          content: JSON.stringify({
            tickets: [
              {
                supermarket: 'COTO',
                address: 'Av. Santa Fe 1000',
                date: '2026-12-10 14:20',
                payment_method: 'Visa Débito 4321',
                total_amount: '4.500,00',
              },
            ],
            items: [
              {
                name: 'YERBA',
                quantity: '1',
                price: '4.500,00',
                total: '4.500,00',
              },
            ],
            adjustments: [],
            custom_fields: {
              // Missing required cae_number, wrong type for iva_rate
              iva_rate: '21%',
            },
          }),
          finishReason: 'stop',
          model: request.model,
          usage: { promptTokens: 300, completionTokens: 80, totalTokens: 380 },
          latencyMs: 500,
        };
      },
    };

    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();

    const result = await extractReceipt(mockProvider, {
      mediaType: 'image/jpeg',
      body: jpeg,
      ocrModel: 'google/gemini-2.5-flash',
      mode: 'single-pass',
      customSchema: {
        id: '11111111-1111-4111-8111-111111111111',
        version: 2,
        name: 'LATAM Fiscal Invoice',
        json_schema: SAMPLE_SCHEMA,
      },
    });

    expect(calls).toHaveLength(1);
    expect(String(calls[0].messages[0].content)).toContain('cae_number');
    expect(result.reviewStatus).toBe('needs_review');
    expect(result.receipt.review_status).toBe('needs_review');
    expect(result.receipt.custom_fields).toEqual({ iva_rate: '21%' });
    expect(result.validationErrors.map((e) => e.path)).toEqual(
      expect.arrayContaining([
        'custom_fields.cae_number',
        'custom_fields.iva_rate',
      ]),
    );
    expect(result.receipt.schema_id).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(result.receipt.schema_version).toBe(2);

    // Direct helper check on valid custom payload
    expect(
      validatePayloadAgainstJsonSchema(SAMPLE_SCHEMA, {
        cae_number: '74123456789012',
        iva_rate: 21,
      }).valid,
    ).toBe(true);
  });
});
