import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

export interface QueryExecutor {
  query<T = any>(sql: string, params?: unknown[]): Promise<T>;
}

export interface VendorMemoryRule {
  id: string;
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
  created_at: Date | string;
  updated_at: Date | string;
}

export interface CreateVendorRuleDto {
  match_tax_id?: string | null;
  tax_id?: string | null;
  match_vendor_normalized?: string | null;
  canonical_vendor_name?: string | null;
  vendor?: string | null;
  default_category?: string | null;
  category?: string | null;
  default_gl_account?: string | null;
  default_tax_code?: string | null;
  field_overrides?: Record<string, unknown>;
  auto_approve?: boolean;
  autoApprove?: boolean;
  retroactive?: boolean;
  is_active?: boolean;
}

export type UpdateVendorRuleDto = CreateVendorRuleDto;

export interface ApplyVendorRuleInput {
  supermarket?: string | null;
  taxId?: string | null;
  category?: string | null;
  reviewStatus?: string | null;
  mathVerified?: boolean;
  explicitFields?: {
    supermarket?: boolean;
    category?: boolean;
    reviewStatus?: boolean;
  };
}

export interface ApplyVendorRuleResult {
  matched: boolean;
  rule?: VendorMemoryRule;
  appliedFields: string[];
  supermarket?: string;
  category?: string;
  reviewStatus?: string;
  provenancePatch: Record<string, unknown>;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeTaxId(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/[^0-9A-Za-z]/g, '')
    .toUpperCase()
    .slice(0, 64);
  return cleaned || null;
}

export function normalizeVendorName(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'’`"]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function cleanOptionalText(
  value: string | null | undefined,
  maxLength = 256,
): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function sanitizeOverrides(
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

function toPublicRule(row: Record<string, unknown>): VendorMemoryRule {
  return {
    id: String(row.id),
    match_tax_id: (row.match_tax_id as string | null) ?? null,
    match_vendor_normalized:
      (row.match_vendor_normalized as string | null) ?? null,
    canonical_vendor_name: (row.canonical_vendor_name as string | null) ?? null,
    default_category: (row.default_category as string | null) ?? null,
    default_gl_account: (row.default_gl_account as string | null) ?? null,
    default_tax_code: (row.default_tax_code as string | null) ?? null,
    field_overrides:
      (row.field_overrides as Record<string, unknown> | null) ?? {},
    auto_approve: Boolean(row.auto_approve),
    retroactive: Boolean(row.retroactive),
    hit_count: Number(row.hit_count ?? 0),
    is_active: row.is_active !== false,
    created_at: row.created_at as Date | string,
    updated_at: row.updated_at as Date | string,
  };
}

@Injectable()
export class VendorMemoryService {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  async list(userEmail: string): Promise<VendorMemoryRule[]> {
    const rows = await this.database.query<Record<string, unknown>[]>(
      `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
              default_category, default_gl_account, default_tax_code,
              field_overrides, auto_approve, retroactive, hit_count,
              is_active, created_at, updated_at
       FROM vendor_memory_rules
       WHERE user_email = $1
       ORDER BY updated_at DESC, id DESC`,
      [userEmail],
    );
    return (rows ?? []).map(toPublicRule);
  }

  async findMatchingRule(
    userEmail: string,
    candidate: { taxId?: string | null; vendor?: string | null },
    executor: QueryExecutor = this.database,
  ): Promise<VendorMemoryRule | null> {
    const normTax = normalizeTaxId(candidate.taxId);
    const normVendor = normalizeVendorName(candidate.vendor);
    if (!normTax && !normVendor) return null;

    if (normTax) {
      const taxRows = await executor.query<Record<string, unknown>[]>(
        `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                default_category, default_gl_account, default_tax_code,
                field_overrides, auto_approve, retroactive, hit_count,
                is_active, created_at, updated_at
         FROM vendor_memory_rules
         WHERE user_email = $1 AND is_active = true AND match_tax_id = $2
         LIMIT 1`,
        [userEmail, normTax],
      );
      if (taxRows?.length) return toPublicRule(taxRows[0]);
    }

    if (normVendor) {
      const vendorRows = await executor.query<Record<string, unknown>[]>(
        `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                default_category, default_gl_account, default_tax_code,
                field_overrides, auto_approve, retroactive, hit_count,
                is_active, created_at, updated_at
         FROM vendor_memory_rules
         WHERE user_email = $1 AND is_active = true AND match_vendor_normalized = $2
         LIMIT 1`,
        [userEmail, normVendor],
      );
      if (vendorRows?.length) return toPublicRule(vendorRows[0]);
    }

    return null;
  }

  async applyRuleToDocument(
    userEmail: string,
    input: ApplyVendorRuleInput,
    executor: QueryExecutor = this.database,
    options: { incrementHitCount?: boolean } = { incrementHitCount: true },
  ): Promise<ApplyVendorRuleResult> {
    const rule = await this.findMatchingRule(
      userEmail,
      { taxId: input.taxId, vendor: input.supermarket },
      executor,
    );
    if (!rule) {
      return {
        matched: false,
        appliedFields: [],
        supermarket: input.supermarket ?? undefined,
        category: input.category ?? undefined,
        reviewStatus: input.reviewStatus ?? undefined,
        provenancePatch: {},
      };
    }

    const appliedFields: string[] = [];
    let supermarket = input.supermarket?.trim() || '';
    let category = input.category?.trim() || '';
    let reviewStatus = input.reviewStatus ?? undefined;

    if (rule.canonical_vendor_name && !input.explicitFields?.supermarket) {
      supermarket = rule.canonical_vendor_name;
      appliedFields.push('supermarket');
    }
    if (rule.default_category && !input.explicitFields?.category && !category) {
      category = rule.default_category;
      appliedFields.push('category');
    }

    const provenancePatch: Record<string, unknown> = {
      vendor_rule_id: rule.id,
    };

    if (rule.default_gl_account) {
      provenancePatch.gl_account = rule.default_gl_account;
      appliedFields.push('gl_account');
    }
    if (rule.default_tax_code) {
      provenancePatch.tax_code = rule.default_tax_code;
      appliedFields.push('tax_code');
    }
    if (rule.field_overrides && Object.keys(rule.field_overrides).length > 0) {
      provenancePatch.field_overrides = rule.field_overrides;
      for (const key of Object.keys(rule.field_overrides)) {
        appliedFields.push(`field_overrides.${key}`);
      }
    }
    if (
      rule.auto_approve &&
      input.mathVerified &&
      !input.explicitFields?.reviewStatus
    ) {
      reviewStatus = 'verified';
      appliedFields.push('review_status');
    }

    provenancePatch.applied_fields = appliedFields;

    if (options.incrementHitCount !== false && appliedFields.length > 0) {
      await executor.query(
        `UPDATE vendor_memory_rules
         SET hit_count = hit_count + 1, updated_at = now()
         WHERE id = $1 AND user_email = $2`,
        [rule.id, userEmail],
      );
    }

    return {
      matched: true,
      rule,
      appliedFields,
      supermarket,
      category,
      reviewStatus,
      provenancePatch,
    };
  }

  async createOrUpsert(
    userEmail: string,
    dto: CreateVendorRuleDto,
    executor: QueryExecutor = this.database,
  ): Promise<{ rule: VendorMemoryRule; updatedTickets: number }> {
    const rawTaxId = dto.match_tax_id ?? dto.tax_id;
    const rawVendor = dto.canonical_vendor_name ?? dto.vendor;
    const matchTaxId = normalizeTaxId(rawTaxId);
    const matchVendorNormalized = normalizeVendorName(
      dto.match_vendor_normalized ?? rawVendor,
    );
    const canonicalVendorName = cleanOptionalText(rawVendor, 200);
    const defaultCategory = cleanOptionalText(
      dto.default_category ?? dto.category,
      128,
    );
    const defaultGlAccount = cleanOptionalText(dto.default_gl_account, 128);
    const defaultTaxCode = cleanOptionalText(dto.default_tax_code, 64);
    const fieldOverrides = sanitizeOverrides(dto.field_overrides);
    const autoApprove = Boolean(dto.auto_approve ?? dto.autoApprove ?? false);
    const retroactive = Boolean(dto.retroactive ?? false);
    const isActive = dto.is_active !== false;

    if (!matchTaxId && !matchVendorNormalized) {
      throw new BadRequestException(
        'Provide at least a vendor name or a tax ID for the rule.',
      );
    }

    // Look for an existing owned rule matching by tax ID (priority 1) or vendor (priority 2).
    let existing: Record<string, unknown> | undefined;
    if (matchTaxId) {
      const rows = await executor.query<Record<string, unknown>[]>(
        `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                default_category, default_gl_account, default_tax_code,
                field_overrides, auto_approve, retroactive, hit_count,
                is_active, created_at, updated_at
         FROM vendor_memory_rules
         WHERE user_email = $1 AND match_tax_id = $2
         LIMIT 1`,
        [userEmail, matchTaxId],
      );
      existing = rows?.[0];
    }
    if (!existing && matchVendorNormalized) {
      const rows = await executor.query<Record<string, unknown>[]>(
        `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                default_category, default_gl_account, default_tax_code,
                field_overrides, auto_approve, retroactive, hit_count,
                is_active, created_at, updated_at
         FROM vendor_memory_rules
         WHERE user_email = $1 AND match_vendor_normalized = $2
         LIMIT 1`,
        [userEmail, matchVendorNormalized],
      );
      existing = rows?.[0];
    }

    let savedRow: Record<string, unknown>;
    try {
      if (existing) {
        const [updated] = await executor.query<Record<string, unknown>[]>(
          `UPDATE vendor_memory_rules
           SET match_tax_id = COALESCE($3, match_tax_id),
               match_vendor_normalized = COALESCE($4, match_vendor_normalized),
               canonical_vendor_name = COALESCE($5, canonical_vendor_name),
               default_category = $6,
               default_gl_account = $7,
               default_tax_code = $8,
               field_overrides = $9::jsonb,
               auto_approve = $10,
               retroactive = $11,
               is_active = $12,
               updated_at = now()
           WHERE id = $1 AND user_email = $2
           RETURNING id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                     default_category, default_gl_account, default_tax_code,
                     field_overrides, auto_approve, retroactive, hit_count,
                     is_active, created_at, updated_at`,
          [
            existing.id,
            userEmail,
            matchTaxId,
            matchVendorNormalized,
            canonicalVendorName,
            defaultCategory ?? (existing.default_category as string | null),
            defaultGlAccount ?? (existing.default_gl_account as string | null),
            defaultTaxCode ?? (existing.default_tax_code as string | null),
            JSON.stringify(
              Object.keys(fieldOverrides).length
                ? fieldOverrides
                : existing.field_overrides ?? {},
            ),
            autoApprove,
            retroactive,
            isActive,
          ],
        );
        savedRow = updated;
      } else {
        const id = randomUUID();
        const [inserted] = await executor.query<Record<string, unknown>[]>(
          `INSERT INTO vendor_memory_rules
            (id, user_email, match_tax_id, match_vendor_normalized, canonical_vendor_name,
             default_category, default_gl_account, default_tax_code, field_overrides,
             auto_approve, retroactive, is_active, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, now(), now())
           RETURNING id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                     default_category, default_gl_account, default_tax_code,
                     field_overrides, auto_approve, retroactive, hit_count,
                     is_active, created_at, updated_at`,
          [
            id,
            userEmail,
            matchTaxId,
            matchVendorNormalized,
            canonicalVendorName,
            defaultCategory,
            defaultGlAccount,
            defaultTaxCode,
            JSON.stringify(fieldOverrides),
            autoApprove,
            retroactive,
            isActive,
          ],
        );
        savedRow = inserted;
      }
    } catch (err: any) {
      if (err?.code === '23505') {
        throw new ConflictException(
          'A vendor rule with this tax ID or vendor name already exists.',
        );
      }
      throw err;
    }

    const rule = toPublicRule(savedRow);
    const updatedTickets =
      rule.retroactive && rule.is_active
        ? await this.applyRetroactively(userEmail, rule, executor)
        : 0;
    return { rule, updatedTickets };
  }

  async update(
    id: string,
    userEmail: string,
    dto: UpdateVendorRuleDto,
  ): Promise<{ rule: VendorMemoryRule; updatedTickets: number }> {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException('Vendor rule not found.');
    }

    const [existing] = await this.database.query<Record<string, unknown>[]>(
      `SELECT id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
              default_category, default_gl_account, default_tax_code,
              field_overrides, auto_approve, retroactive, hit_count,
              is_active, created_at, updated_at
       FROM vendor_memory_rules
       WHERE id = $1 AND user_email = $2`,
      [id, userEmail],
    );
    if (!existing) {
      throw new NotFoundException('Vendor rule not found.');
    }

    const hasTax = 'match_tax_id' in dto || 'tax_id' in dto;
    const hasVendor =
      'canonical_vendor_name' in dto ||
      'vendor' in dto ||
      'match_vendor_normalized' in dto;
    const hasCategory = 'default_category' in dto || 'category' in dto;
    const hasAutoApprove = 'auto_approve' in dto || 'autoApprove' in dto;

    const nextTaxId = hasTax
      ? normalizeTaxId(dto.match_tax_id ?? dto.tax_id)
      : (existing.match_tax_id as string | null);
    const nextCanonicalVendor = hasVendor
      ? cleanOptionalText(dto.canonical_vendor_name ?? dto.vendor, 200)
      : (existing.canonical_vendor_name as string | null);
    const nextVendorNorm = hasVendor
      ? normalizeVendorName(
          dto.match_vendor_normalized ??
            dto.canonical_vendor_name ??
            dto.vendor,
        )
      : (existing.match_vendor_normalized as string | null);

    if (!nextTaxId && !nextVendorNorm) {
      throw new BadRequestException(
        'Provide at least a vendor name or a tax ID for the rule.',
      );
    }

    const nextCategory = hasCategory
      ? cleanOptionalText(dto.default_category ?? dto.category, 128)
      : (existing.default_category as string | null);
    const nextGlAccount =
      'default_gl_account' in dto
        ? cleanOptionalText(dto.default_gl_account, 128)
        : (existing.default_gl_account as string | null);
    const nextTaxCode =
      'default_tax_code' in dto
        ? cleanOptionalText(dto.default_tax_code, 64)
        : (existing.default_tax_code as string | null);
    const nextOverrides =
      'field_overrides' in dto
        ? sanitizeOverrides(dto.field_overrides)
        : (existing.field_overrides as Record<string, unknown>) ?? {};
    const nextAutoApprove = hasAutoApprove
      ? Boolean(dto.auto_approve ?? dto.autoApprove)
      : Boolean(existing.auto_approve);
    const nextRetroactive =
      'retroactive' in dto
        ? Boolean(dto.retroactive)
        : Boolean(existing.retroactive);
    const nextIsActive =
      'is_active' in dto
        ? Boolean(dto.is_active)
        : existing.is_active !== false;

    let updatedRow: Record<string, unknown>;
    try {
      const [row] = await this.database.query<Record<string, unknown>[]>(
        `UPDATE vendor_memory_rules
         SET match_tax_id = $3,
             match_vendor_normalized = $4,
             canonical_vendor_name = $5,
             default_category = $6,
             default_gl_account = $7,
             default_tax_code = $8,
             field_overrides = $9::jsonb,
             auto_approve = $10,
             retroactive = $11,
             is_active = $12,
             updated_at = now()
         WHERE id = $1 AND user_email = $2
         RETURNING id, match_tax_id, match_vendor_normalized, canonical_vendor_name,
                   default_category, default_gl_account, default_tax_code,
                   field_overrides, auto_approve, retroactive, hit_count,
                   is_active, created_at, updated_at`,
        [
          id,
          userEmail,
          nextTaxId,
          nextVendorNorm,
          nextCanonicalVendor,
          nextCategory,
          nextGlAccount,
          nextTaxCode,
          JSON.stringify(nextOverrides),
          nextAutoApprove,
          nextRetroactive,
          nextIsActive,
        ],
      );
      updatedRow = row;
    } catch (err: any) {
      if (err?.code === '23505') {
        throw new ConflictException(
          'A vendor rule with this tax ID or vendor name already exists.',
        );
      }
      throw err;
    }

    const rule = toPublicRule(updatedRow);
    const updatedTickets =
      rule.retroactive && rule.is_active
        ? await this.applyRetroactively(userEmail, rule)
        : 0;
    return { rule, updatedTickets };
  }

  async remove(
    id: string,
    userEmail: string,
  ): Promise<{ deleted: true; id: string }> {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException('Vendor rule not found.');
    }
    const deleted = await this.database.query<Array<{ id: string }>>(
      `DELETE FROM vendor_memory_rules
       WHERE id = $1 AND user_email = $2
       RETURNING id`,
      [id, userEmail],
    );
    if (!deleted?.length) {
      throw new NotFoundException('Vendor rule not found.');
    }
    return { deleted: true, id };
  }

  async learnFromTicket(
    userEmail: string,
    ticketId: string,
    overrides?: Partial<CreateVendorRuleDto>,
    executor: QueryExecutor = this.database,
  ): Promise<{ rule: VendorMemoryRule; updatedTickets: number }> {
    if (!UUID_REGEX.test(ticketId)) {
      throw new NotFoundException('Ticket not found.');
    }
    const [ticket] = await executor.query<
      Array<{
        id: string;
        supermarket: string;
        tax_id: string;
        category: string;
      }>
    >(
      `SELECT id, supermarket, tax_id, category
       FROM tickets
       WHERE id = $1 AND user_email = $2`,
      [ticketId, userEmail],
    );
    if (!ticket) {
      throw new NotFoundException('Ticket not found.');
    }

    return this.createOrUpsert(
      userEmail,
      {
        match_tax_id:
          overrides?.match_tax_id ?? overrides?.tax_id ?? ticket.tax_id,
        canonical_vendor_name:
          overrides?.canonical_vendor_name ??
          overrides?.vendor ??
          ticket.supermarket,
        default_category:
          overrides?.default_category ?? overrides?.category ?? ticket.category,
        default_gl_account: overrides?.default_gl_account,
        default_tax_code: overrides?.default_tax_code,
        field_overrides: overrides?.field_overrides,
        auto_approve: overrides?.auto_approve ?? overrides?.autoApprove,
        retroactive: overrides?.retroactive,
        is_active: overrides?.is_active ?? true,
      },
      executor,
    );
  }

  async applyRetroactively(
    userEmail: string,
    rule: VendorMemoryRule,
    executor: QueryExecutor = this.database,
  ): Promise<number> {
    if (!rule.default_category && !rule.canonical_vendor_name) return 0;

    const ownedTickets = await executor.query<
      Array<{
        id: string;
        supermarket: string;
        tax_id: string;
        category: string;
        provenance: Record<string, unknown> | null;
      }>
    >(
      `SELECT id, supermarket, tax_id, category, provenance
       FROM tickets
       WHERE user_email = $1`,
      [userEmail],
    );

    let updatedCount = 0;
    for (const ticket of ownedTickets ?? []) {
      const taxMatch =
        Boolean(rule.match_tax_id) &&
        normalizeTaxId(ticket.tax_id) === rule.match_tax_id;
      const vendorMatch =
        Boolean(rule.match_vendor_normalized) &&
        normalizeVendorName(ticket.supermarket) ===
          rule.match_vendor_normalized;

      if (!taxMatch && !vendorMatch) continue;

      const nextCategory = rule.default_category ?? ticket.category;
      const nextSupermarket = rule.canonical_vendor_name || ticket.supermarket;
      const appliedFields: string[] = [];
      if (rule.default_category && nextCategory !== ticket.category) {
        appliedFields.push('category');
      }
      if (
        rule.canonical_vendor_name &&
        nextSupermarket !== ticket.supermarket
      ) {
        appliedFields.push('supermarket');
      }
      if (!appliedFields.length) continue;

      const nextProvenance = {
        ...(ticket.provenance ?? {}),
        vendor_rule_id: rule.id,
        applied_fields: appliedFields,
      };

      await executor.query(
        `UPDATE tickets
         SET category = $3,
             supermarket = $4,
             provenance = $5::jsonb,
             updated_at = now()
         WHERE id = $1 AND user_email = $2`,
        [
          ticket.id,
          userEmail,
          nextCategory,
          nextSupermarket,
          JSON.stringify(nextProvenance),
        ],
      );
      updatedCount++;
    }

    if (updatedCount > 0) {
      await executor.query(
        `UPDATE vendor_memory_rules
         SET hit_count = hit_count + $3, updated_at = now()
         WHERE id = $1 AND user_email = $2`,
        [rule.id, userEmail, updatedCount],
      );
    }

    return updatedCount;
  }
}
