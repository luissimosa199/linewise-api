import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import Ajv2020 from 'ajv/dist/2020';
import type { ErrorObject } from 'ajv';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import type { SchemaValidationError } from './canonical-document.schema';

export const SCHEMA_SCOPE_TYPES = ['tenant', 'inbox', 'api_key'] as const;
export type SchemaScopeType = (typeof SCHEMA_SCOPE_TYPES)[number];

export type CustomSchemaRecord = {
  id: string;
  user_email: string;
  scope_type: SchemaScopeType;
  scope_id: string | null;
  name: string;
  version: number;
  json_schema: Record<string, unknown>;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type CreateCustomSchemaInput = {
  name: string;
  scope_type?: SchemaScopeType;
  scope_id?: string | null;
  json_schema: Record<string, unknown>;
};

export type UpdateCustomSchemaInput = {
  name?: string;
  scope_type?: SchemaScopeType;
  scope_id?: string | null;
  json_schema?: Record<string, unknown>;
  is_active?: boolean;
};

export type ExtractionSchemaContext = {
  apiKeyId?: string | null;
  inboxId?: string | null;
};

export type SchemaValidationResult = {
  valid: boolean;
  errors: SchemaValidationError[];
};

const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_PROPERTIES = 100;
const DISALLOWED_KEYWORDS = new Set([
  '$dynamicRef',
  '$dynamicAnchor',
  '$recursiveRef',
  '$recursiveAnchor',
  '$vocabulary',
]);
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createAjv(): Ajv2020 {
  return new Ajv2020({
    allErrors: true,
    strict: false,
    validateSchema: true,
  });
}

function inspectSchemaNode(
  node: unknown,
  depth: number,
  counters: { properties: number },
  path: string,
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new BadRequestException(
      `JSON Schema exceeds maximum nesting depth of ${MAX_SCHEMA_DEPTH} at ${path}.`,
    );
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      inspectSchemaNode(node[i], depth + 1, counters, `${path}[${i}]`);
    }
    return;
  }
  if (!isPlainObject(node)) return;

  for (const [key, value] of Object.entries(node)) {
    if (DISALLOWED_KEYWORDS.has(key)) {
      throw new BadRequestException(
        `Unsupported JSON Schema keyword "${key}" at ${path}.`,
      );
    }
    if (key === '$ref' && typeof value === 'string') {
      if (!value.startsWith('#/')) {
        throw new BadRequestException(
          `External $ref "${value}" is not allowed at ${path}. Only local "#/" references are supported.`,
        );
      }
    }
    if (key === 'properties' && isPlainObject(value)) {
      counters.properties += Object.keys(value).length;
      if (counters.properties > MAX_SCHEMA_PROPERTIES) {
        throw new BadRequestException(
          `JSON Schema exceeds maximum property count of ${MAX_SCHEMA_PROPERTIES}.`,
        );
      }
    }
    inspectSchemaNode(value, depth + 1, counters, `${path}.${key}`);
  }
}

export function assertValidCustomJsonSchema(
  schema: unknown,
): asserts schema is Record<string, unknown> {
  if (!isPlainObject(schema)) {
    throw new BadRequestException('json_schema must be a JSON object.');
  }

  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_BYTES) {
    throw new BadRequestException(
      `json_schema exceeds maximum allowed size of ${MAX_SCHEMA_BYTES} bytes.`,
    );
  }

  if (schema.type !== undefined && schema.type !== 'object') {
    throw new BadRequestException(
      'Top-level json_schema "type" must be "object".',
    );
  }

  inspectSchemaNode(schema, 0, { properties: 0 }, '$');

  const ajv = createAjv();
  try {
    ajv.compile(schema);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Invalid JSON Schema.';
    throw new BadRequestException(`Invalid JSON Schema: ${message}`);
  }
}

export function validatePayloadAgainstJsonSchema(
  jsonSchema: Record<string, unknown>,
  payload: unknown,
): SchemaValidationResult {
  const ajv = createAjv();
  const validate = ajv.compile(jsonSchema);
  const valid = Boolean(validate(payload));
  if (valid) {
    return { valid: true, errors: [] };
  }
  const errors: SchemaValidationError[] = (validate.errors ?? []).map(
    (err: ErrorObject) => {
      const pointer = err.instancePath
        ? err.instancePath.replace(/^\//, '').replace(/\//g, '.')
        : '';
      const missingProp =
        err.keyword === 'required' &&
        typeof (err.params as { missingProperty?: unknown })
          ?.missingProperty === 'string'
          ? (err.params as { missingProperty: string }).missingProperty
          : '';
      const path = [pointer, missingProp].filter(Boolean).join('.') || '$';
      return {
        path,
        message: err.message ?? 'Schema validation failed',
        code: err.keyword,
      };
    },
  );
  return { valid: false, errors };
}

function normalizeScope(
  scopeType: unknown,
  scopeId: unknown,
): { scopeType: SchemaScopeType; scopeId: string | null } {
  const resolvedType = (scopeType ?? 'tenant') as SchemaScopeType;
  if (!SCHEMA_SCOPE_TYPES.includes(resolvedType)) {
    throw new BadRequestException(
      `scope_type must be one of: ${SCHEMA_SCOPE_TYPES.join(', ')}.`,
    );
  }
  const trimmedId =
    typeof scopeId === 'string' && scopeId.trim() ? scopeId.trim() : null;
  if (resolvedType === 'tenant') {
    return { scopeType: 'tenant', scopeId: null };
  }
  if (!trimmedId) {
    throw new BadRequestException(
      `scope_id is required when scope_type is "${resolvedType}".`,
    );
  }
  return { scopeType: resolvedType, scopeId: trimmedId };
}

function normalizeName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new BadRequestException('name is required.');
  }
  const trimmed = name.trim();
  if (trimmed.length > 128) {
    throw new BadRequestException('name must be 128 characters or fewer.');
  }
  return trimmed;
}

export async function resolveCustomSchemaFromDb(
  database: Pick<DataSource, 'query'>,
  userEmail: string,
  context?: ExtractionSchemaContext,
): Promise<CustomSchemaRecord | null> {
  const apiKeyId = context?.apiKeyId?.trim() || null;
  const inboxId = context?.inboxId?.trim() || null;

  const rows = await database.query<CustomSchemaRecord[]>(
    `SELECT id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at
     FROM custom_schemas
     WHERE user_email = $1
       AND is_active = true
       AND (
         (scope_type = 'api_key' AND $2::text IS NOT NULL AND scope_id = $2)
         OR (scope_type = 'inbox' AND $3::text IS NOT NULL AND scope_id = $3)
         OR (scope_type = 'tenant' AND scope_id IS NULL)
       )
     ORDER BY
       CASE scope_type
         WHEN 'api_key' THEN 1
         WHEN 'inbox' THEN 2
         WHEN 'tenant' THEN 3
         ELSE 4
       END ASC,
       updated_at DESC,
       version DESC
     LIMIT 1`,
    [userEmail, apiKeyId, inboxId],
  );
  return rows[0] ?? null;
}

@Injectable()
export class SchemasService {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  async list(
    userEmail: string,
    scopeType?: string,
  ): Promise<CustomSchemaRecord[]> {
    if (scopeType !== undefined && scopeType !== '') {
      if (!SCHEMA_SCOPE_TYPES.includes(scopeType as SchemaScopeType)) {
        throw new BadRequestException(
          `scope_type must be one of: ${SCHEMA_SCOPE_TYPES.join(', ')}.`,
        );
      }
      return this.database.query<CustomSchemaRecord[]>(
        `SELECT id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at
         FROM custom_schemas
         WHERE user_email = $1 AND is_active = true AND scope_type = $2
         ORDER BY updated_at DESC, created_at DESC`,
        [userEmail, scopeType],
      );
    }

    return this.database.query<CustomSchemaRecord[]>(
      `SELECT id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at
       FROM custom_schemas
       WHERE user_email = $1 AND is_active = true
       ORDER BY updated_at DESC, created_at DESC`,
      [userEmail],
    );
  }

  async getById(id: string, userEmail: string): Promise<CustomSchemaRecord> {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException('Custom schema not found.');
    }
    const [row] = await this.database.query<CustomSchemaRecord[]>(
      `SELECT id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at
       FROM custom_schemas
       WHERE id = $1 AND user_email = $2 AND is_active = true`,
      [id, userEmail],
    );
    if (!row) {
      throw new NotFoundException('Custom schema not found.');
    }
    return row;
  }

  async create(
    userEmail: string,
    input: CreateCustomSchemaInput,
  ): Promise<CustomSchemaRecord> {
    const name = normalizeName(input?.name);
    const { scopeType, scopeId } = normalizeScope(
      input?.scope_type,
      input?.scope_id,
    );
    assertValidCustomJsonSchema(input?.json_schema);

    const id = randomUUID();
    const [created] = await this.database.query<CustomSchemaRecord[]>(
      `INSERT INTO custom_schemas
         (id, user_email, scope_type, scope_id, name, version, json_schema, is_active)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, true)
       RETURNING id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at`,
      [
        id,
        userEmail,
        scopeType,
        scopeId,
        name,
        JSON.stringify(input.json_schema),
      ],
    );
    return created;
  }

  async update(
    id: string,
    userEmail: string,
    input: UpdateCustomSchemaInput,
  ): Promise<CustomSchemaRecord> {
    const existing = await this.getById(id, userEmail);

    const nextName =
      input?.name !== undefined ? normalizeName(input.name) : existing.name;
    const { scopeType, scopeId } =
      input?.scope_type !== undefined || input?.scope_id !== undefined
        ? normalizeScope(
            input.scope_type ?? existing.scope_type,
            input.scope_id !== undefined ? input.scope_id : existing.scope_id,
          )
        : { scopeType: existing.scope_type, scopeId: existing.scope_id };

    const nextSchema =
      input?.json_schema !== undefined
        ? input.json_schema
        : existing.json_schema;
    if (input?.json_schema !== undefined) {
      assertValidCustomJsonSchema(nextSchema);
    }

    const nextActive =
      typeof input?.is_active === 'boolean'
        ? input.is_active
        : existing.is_active;

    const [updated] = await this.database.query<CustomSchemaRecord[]>(
      `UPDATE custom_schemas
       SET name = $3,
           scope_type = $4,
           scope_id = $5,
           json_schema = $6::jsonb,
           is_active = $7,
           version = version + 1,
           updated_at = now()
       WHERE id = $1 AND user_email = $2
       RETURNING id, user_email, scope_type, scope_id, name, version, json_schema, is_active, created_at, updated_at`,
      [
        id,
        userEmail,
        nextName,
        scopeType,
        scopeId,
        JSON.stringify(nextSchema),
        nextActive,
      ],
    );
    if (!updated) {
      throw new NotFoundException('Custom schema not found.');
    }
    return updated;
  }

  async remove(
    id: string,
    userEmail: string,
  ): Promise<{ id: string; deleted: boolean }> {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException('Custom schema not found.');
    }
    const rows = await this.database.query<{ id: string }[]>(
      `UPDATE custom_schemas
       SET is_active = false, updated_at = now()
       WHERE id = $1 AND user_email = $2 AND is_active = true
       RETURNING id`,
      [id, userEmail],
    );
    if (!rows.length) {
      throw new NotFoundException('Custom schema not found.');
    }
    return { id: rows[0].id, deleted: true };
  }

  async validatePayload(
    id: string,
    userEmail: string,
    payload: unknown,
  ): Promise<SchemaValidationResult & { schema_id: string; version: number }> {
    const record = await this.getById(id, userEmail);
    const result = validatePayloadAgainstJsonSchema(
      record.json_schema,
      payload,
    );
    return {
      schema_id: record.id,
      version: record.version,
      ...result,
    };
  }

  resolveForExtraction(
    userEmail: string,
    context?: ExtractionSchemaContext,
  ): Promise<CustomSchemaRecord | null> {
    return resolveCustomSchemaFromDb(this.database, userEmail, context);
  }
}
