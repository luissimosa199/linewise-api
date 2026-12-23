import {
  BadRequestException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Discount, Ticket, TicketItem } from './entities/ticket.entity';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { SupermarketUtils } from 'src/utilities/supermarket.util';
import {
  fromMinorUnits,
  MathOverrideAuditSchema,
  MathReconciliationReportSchema,
  reconcileMath,
  TaxBreakdownLineSchema,
  toMinorUnits,
  type MathOverrideAudit,
  type MathReconciliationReport,
  type TaxBreakdownLine,
} from '../receipt-uploads/math-reconciler';
import { VendorMemoryService } from '../vendor-memory/vendor-memory.service';

const UUID_FROM_URL = /^receipt-upload:([0-9a-f-]+)$/i;

const PHOTO_SOURCE_SQL = `(receipt_upload_id IS NOT NULL OR og_ticket_url LIKE 'receipt-upload:%')`;
const TICKET_SOURCE_SQL = `(receipt_upload_id IS NULL AND (og_ticket_url IS NULL OR og_ticket_url NOT LIKE 'receipt-upload:%'))`;
const PHOTO_SOURCE_ALIASED_SQL = `(t.receipt_upload_id IS NOT NULL OR t.og_ticket_url LIKE 'receipt-upload:%')`;
const TICKET_SOURCE_ALIASED_SQL = `(t.receipt_upload_id IS NULL AND (t.og_ticket_url IS NULL OR t.og_ticket_url NOT LIKE 'receipt-upload:%'))`;

export type TicketListOptions = {
  q?: string;
  status?: string;
  source?: string;
  currency?: string;
  sort?: string;
};

export type TicketsSourceSummary = {
  total: number;
  needs_review_count: number;
  verified_count: number;
  touchless_count: number;
};

export type TicketsSummary = {
  total_all: number;
  needs_review_count: number;
  verified_count: number;
  touchless_count: number;
  synced_this_month: number;
  currencies: string[];
  by_source?: {
    photo: TicketsSourceSummary;
    ticket: TicketsSourceSummary;
  };
};

export type BulkReviewDto = {
  review_status?: string;
  source?: string;
  ids?: string[];
};

const SORT_ORDER_SQL: Record<string, string> = {
  date_desc: 't.date DESC, t.id DESC',
  date_asc: 't.date ASC, t.id DESC',
  total_desc: 't.total_amount DESC, t.date DESC, t.id DESC',
  total_asc: 't.total_amount ASC, t.date DESC, t.id DESC',
};

function toMoney(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : fallback;
}

@Injectable()
export class TicketsService {
  constructor(
    @InjectRepository(Ticket)
    private ticketsRepository: Repository<Ticket>,
    @InjectRepository(TicketItem)
    private ticketItemRepository: Repository<TicketItem>,
    @InjectRepository(Discount)
    private discountRepository: Repository<Discount>,
    @InjectDataSource()
    private dataSource: DataSource,
    @Optional()
    private readonly vendorMemory?: VendorMemoryService,
  ) {}

  async findAll(
    username: string,
    page: number,
    limit: number,
    options?: TicketListOptions,
  ) {
    const safePage = Number.isSafeInteger(page) && page > 0 ? page : 1;
    const safeLimit =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;
    const q = options?.q?.trim() || '';
    const status = options?.status?.trim().toLowerCase() || '';
    const source = options?.source?.trim().toLowerCase() || '';
    const currency = options?.currency?.trim().toUpperCase() || '';
    const sortKey =
      options?.sort && SORT_ORDER_SQL[options.sort]
        ? options.sort
        : 'date_desc';
    const hasFilterOrCustomSort = Boolean(
      q ||
        (status && status !== 'all' && status !== 'synced') ||
        source ||
        currency ||
        sortKey !== 'date_desc',
    );

    try {
      if (!hasFilterOrCustomSort) {
        const [[rawTicket, totalCount], summary] = await Promise.all([
          this.ticketsRepository.findAndCount({
            where: {
              user_email: username,
            },
            order: {
              date: 'DESC',
              // A purchase date can span pages. Break ties with a unique key.
              id: 'DESC',
            },
            skip: (safePage - 1) * safeLimit,
            take: safeLimit,
          }),
          this.getSummary(username),
        ]);

        if (!rawTicket || rawTicket.length === 0) {
          if (safePage === 1 && totalCount === 0 && !options) {
            return {
              message: 'This user has no tickets yet.',
              status: HttpStatus.NO_CONTENT,
            };
          }
          return {
            tickets: [],
            total: totalCount,
            page: safePage,
            limit: safeLimit,
            hasNextPage: false,
            ...(summary ? { summary } : {}),
          };
        }

        const tickets = await Promise.all(
          rawTicket.map((ticket) => this.toTicketResponse(ticket, false)),
        );

        return {
          tickets,
          total: totalCount,
          page: safePage,
          limit: safeLimit,
          hasNextPage: safePage * safeLimit < totalCount,
          ...(summary ? { summary } : {}),
        };
      }

      const conditions: string[] = ['t.user_email = $1'];
      const params: unknown[] = [username];
      const nextParam = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };

      if (status === 'needs_review') {
        conditions.push(`t.review_status = 'needs_review'`);
      } else if (status === 'verified') {
        conditions.push(`t.review_status = 'verified'`);
      } else if (status === 'duplicate') {
        // Server-side duplicate classification is not yet persisted; return no saved rows.
        conditions.push('FALSE');
      }

      if (source === 'photo') {
        conditions.push(PHOTO_SOURCE_ALIASED_SQL);
      } else if (source === 'ticket') {
        conditions.push(TICKET_SOURCE_ALIASED_SQL);
      }

      if (currency) {
        const p = nextParam(currency);
        conditions.push(`COALESCE(NULLIF(t.currency, ''), 'ARS') = ${p}`);
      }

      if (q) {
        const p = nextParam(`%${q}%`);
        conditions.push(
          `(t.supermarket ILIKE ${p} OR t.address ILIKE ${p} OR t.tax_id ILIKE ${p} OR t.category ILIKE ${p} OR t.id::text ILIKE ${p} OR EXISTS (SELECT 1 FROM ticket_items ti WHERE ti.ticket_id = t.id AND ti.name ILIKE ${p}))`,
        );
      }

      const whereSql = conditions.join(' AND ');
      const orderSql = SORT_ORDER_SQL[sortKey];
      const offset = (safePage - 1) * safeLimit;
      const limitParam = nextParam(safeLimit);
      const offsetParam = nextParam(offset);

      const countParams = params.slice(0, params.length - 2);
      const [rawTicket, countRows, summary] = await Promise.all([
        this.dataSource.query<Ticket[]>(
          `SELECT t.id, t.logo_link, t.total_amount, t.address, t.date,
                  t.payment_method, t.og_ticket_url, t.supermarket,
                  t.currency, t.tax_id, t.category, t.taxes, t.perceptions,
                  t.review_status, t.review_decisions, t.provenance,
                  t.receipt_upload_id, t.revision, t.created_at, t.updated_at
           FROM tickets t
           WHERE ${whereSql}
           ORDER BY ${orderSql}
           LIMIT ${limitParam} OFFSET ${offsetParam}`,
          params,
        ),
        this.dataSource.query<Array<{ total: string | number }>>(
          `SELECT COUNT(*)::int AS total FROM tickets t WHERE ${whereSql}`,
          countParams,
        ),
        this.getSummary(username, source),
      ]);

      const totalCount = Number(countRows?.[0]?.total ?? 0);
      const tickets = await Promise.all(
        (rawTicket ?? []).map((ticket) => this.toTicketResponse(ticket, false)),
      );

      return {
        tickets,
        total: totalCount,
        page: safePage,
        limit: safeLimit,
        hasNextPage: safePage * safeLimit < totalCount,
        ...(summary ? { summary } : {}),
      };
    } catch {
      throw new InternalServerErrorException('Error retrieving tickets.');
    }
  }

  private async getSummary(
    username: string,
    source?: string,
  ): Promise<TicketsSummary | null> {
    if (!this.dataSource) return null;
    const scopeFilter =
      source === 'photo'
        ? PHOTO_SOURCE_SQL
        : source === 'ticket'
        ? TICKET_SOURCE_SQL
        : 'TRUE';
    try {
      const [aggRows, currencyRows] = await Promise.all([
        this.dataSource.query<
          Array<{
            total_all: string | number;
            needs_review_count: string | number;
            verified_count: string | number;
            touchless_count: string | number;
            synced_this_month: string | number;
            photo_total?: string | number;
            photo_needs_review_count?: string | number;
            photo_verified_count?: string | number;
            photo_touchless_count?: string | number;
            ticket_total?: string | number;
            ticket_needs_review_count?: string | number;
            ticket_verified_count?: string | number;
            ticket_touchless_count?: string | number;
          }>
        >(
          `SELECT
             COUNT(*) FILTER (WHERE ${scopeFilter})::int AS total_all,
             COUNT(*) FILTER (WHERE ${scopeFilter} AND review_status = 'needs_review')::int AS needs_review_count,
             COUNT(*) FILTER (WHERE ${scopeFilter} AND review_status = 'verified')::int AS verified_count,
             COUNT(*) FILTER (
               WHERE ${scopeFilter}
                 AND review_status = 'verified'
                 AND COALESCE(review_decisions->>'reviewed_by', '') = ''
             )::int AS touchless_count,
             COUNT(*) FILTER (
               WHERE ${scopeFilter}
                 AND date_trunc('month', created_at) = date_trunc('month', NOW())
             )::int AS synced_this_month,
             COUNT(*) FILTER (WHERE ${PHOTO_SOURCE_SQL})::int AS photo_total,
             COUNT(*) FILTER (WHERE ${PHOTO_SOURCE_SQL} AND review_status = 'needs_review')::int AS photo_needs_review_count,
             COUNT(*) FILTER (WHERE ${PHOTO_SOURCE_SQL} AND review_status = 'verified')::int AS photo_verified_count,
             COUNT(*) FILTER (
               WHERE ${PHOTO_SOURCE_SQL}
                 AND review_status = 'verified'
                 AND COALESCE(review_decisions->>'reviewed_by', '') = ''
             )::int AS photo_touchless_count,
             COUNT(*) FILTER (WHERE ${TICKET_SOURCE_SQL})::int AS ticket_total,
             COUNT(*) FILTER (WHERE ${TICKET_SOURCE_SQL} AND review_status = 'needs_review')::int AS ticket_needs_review_count,
             COUNT(*) FILTER (WHERE ${TICKET_SOURCE_SQL} AND review_status = 'verified')::int AS ticket_verified_count,
             COUNT(*) FILTER (
               WHERE ${TICKET_SOURCE_SQL}
                 AND review_status = 'verified'
                 AND COALESCE(review_decisions->>'reviewed_by', '') = ''
             )::int AS ticket_touchless_count
           FROM tickets
           WHERE user_email = $1`,
          [username],
        ),
        this.dataSource.query<Array<{ currency: string }>>(
          `SELECT DISTINCT COALESCE(NULLIF(currency, ''), 'ARS') AS currency
           FROM tickets
           WHERE user_email = $1
           ORDER BY currency ASC`,
          [username],
        ),
      ]);
      const agg = aggRows?.[0];
      if (!agg) return null;
      return {
        total_all: Number(agg.total_all ?? 0),
        needs_review_count: Number(agg.needs_review_count ?? 0),
        verified_count: Number(agg.verified_count ?? 0),
        touchless_count: Number(agg.touchless_count ?? 0),
        synced_this_month: Number(agg.synced_this_month ?? 0),
        currencies: (currencyRows ?? [])
          .map((row) => row.currency)
          .filter(Boolean),
        by_source: {
          photo: {
            total: Number(agg.photo_total ?? 0),
            needs_review_count: Number(agg.photo_needs_review_count ?? 0),
            verified_count: Number(agg.photo_verified_count ?? 0),
            touchless_count: Number(agg.photo_touchless_count ?? 0),
          },
          ticket: {
            total: Number(agg.ticket_total ?? 0),
            needs_review_count: Number(agg.ticket_needs_review_count ?? 0),
            verified_count: Number(agg.ticket_verified_count ?? 0),
            touchless_count: Number(agg.ticket_touchless_count ?? 0),
          },
        },
      };
    } catch {
      return null;
    }
  }

  async bulkReview(
    user_email: string,
    dto: BulkReviewDto,
  ): Promise<{ updated: number }> {
    const reviewStatus = dto?.review_status?.trim().toLowerCase();
    if (reviewStatus !== 'verified' && reviewStatus !== 'needs_review') {
      throw new BadRequestException(
        'review_status must be "verified" or "needs_review".',
      );
    }

    const source = dto?.source?.trim().toLowerCase() || '';
    if (source && source !== 'photo' && source !== 'ticket') {
      throw new BadRequestException('source must be "photo" or "ticket".');
    }

    const ids = Array.isArray(dto?.ids)
      ? dto.ids
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      : [];

    if (!source && ids.length === 0) {
      throw new BadRequestException(
        'Provide at least one of source ("photo" | "ticket") or non-empty ids.',
      );
    }

    const reviewDecisionPatch = JSON.stringify({
      reviewed_at: new Date().toISOString(),
      reviewed_by: user_email,
      bulk: true,
    });

    const conditions = ['user_email = $1'];
    const params: unknown[] = [user_email, reviewStatus, reviewDecisionPatch];

    if (source === 'photo') {
      conditions.push(PHOTO_SOURCE_SQL);
    } else if (source === 'ticket') {
      conditions.push(TICKET_SOURCE_SQL);
    }

    if (ids.length > 0) {
      params.push(ids);
      conditions.push(`id = ANY($${params.length}::uuid[])`);
    }

    const updatedRows = await this.dataSource.transaction((manager) =>
      manager.query<Array<{ id: string }>>(
        `UPDATE tickets
         SET review_status = $2,
             review_decisions = COALESCE(review_decisions, '{}'::jsonb) || $3::jsonb,
             revision = revision + 1,
             updated_at = now()
         WHERE ${conditions.join(' AND ')}
         RETURNING id`,
        params,
      ),
    );

    return { updated: Array.isArray(updatedRows) ? updatedRows.length : 0 };
  }

  async findOne(id: string, user_email: string) {
    const ticket = await this.findOwnedTicket(id, user_email);
    return ticket ? this.toTicketResponse(ticket, true) : null;
  }

  async update(
    id: string,
    user_email: string,
    dto: UpdateTicketDto,
    idempotencyKey?: string,
  ) {
    const normalizedKey = idempotencyKey?.trim() || null;

    await this.dataSource.transaction(async (manager) => {
      const [existing] = await manager.query<
        Array<{
          id: string;
          supermarket: string;
          address: string;
          date: string;
          payment_method: string;
          tax_id: string;
          currency: string;
          category: string;
          total_amount: string | number;
          taxes: string | number;
          perceptions: string | number;
          review_status: string;
          review_decisions: Record<string, unknown> | null;
          provenance: Record<string, unknown> | null;
          last_idempotency_key: string | null;
          revision: number;
        }>
      >(
        `SELECT id, supermarket, address, date, payment_method, tax_id, currency,
                category, total_amount, taxes, perceptions, review_status,
                review_decisions, provenance, last_idempotency_key, revision
         FROM tickets
         WHERE id = $1 AND user_email = $2
         FOR UPDATE`,
        [id, user_email],
      );

      if (!existing) {
        throw new NotFoundException(
          `Ticket #${id} not found or doesn't belong to user`,
        );
      }

      if (normalizedKey && existing.last_idempotency_key === normalizedKey) {
        return;
      }

      const rawSupermarket = (
        dto.supermarket ??
        existing.supermarket ??
        ''
      ).trim();
      const matchedSupermarket = rawSupermarket
        ? SupermarketUtils.getSupermarketFromName(rawSupermarket)
        : undefined;
      const supermarket = rawSupermarket || existing.supermarket || 'OTRO';
      const logoLink = matchedSupermarket
        ? SupermarketUtils.getLogo(matchedSupermarket) ?? ''
        : undefined;

      const currency =
        (dto.currency ?? existing.currency ?? 'ARS')
          .trim()
          .toUpperCase()
          .slice(0, 8) || 'ARS';

      const validTaxLines: TaxBreakdownLine[] | undefined = Array.isArray(
        dto.tax_lines,
      )
        ? dto.tax_lines
            .map((line) => TaxBreakdownLineSchema.safeParse(line))
            .filter(
              (result): result is { success: true; data: TaxBreakdownLine } =>
                result.success,
            )
            .map((result) => result.data)
        : undefined;

      const nextTaxes =
        dto.taxes !== undefined
          ? toMoney(dto.taxes)
          : validTaxLines !== undefined
          ? fromMinorUnits(
              validTaxLines
                .filter((line) => line.category === 'tax')
                .reduce(
                  (sum, line) => sum + (toMinorUnits(line.amount) ?? 0),
                  0,
                ),
            )
          : toMoney(existing.taxes);

      const nextPerceptions =
        dto.perceptions !== undefined
          ? toMoney(dto.perceptions)
          : validTaxLines !== undefined
          ? fromMinorUnits(
              validTaxLines
                .filter((line) => line.category === 'perception')
                .reduce(
                  (sum, line) => sum + (toMinorUnits(line.amount) ?? 0),
                  0,
                ),
            )
          : toMoney(existing.perceptions);

      const nextTotalAmount =
        dto.total_amount !== undefined
          ? toMoney(dto.total_amount)
          : toMoney(existing.total_amount);

      const nowIso = new Date().toISOString();
      const existingDecisions = existing.review_decisions ?? {};
      const existingAuditEvents = Array.isArray(existingDecisions.audit_events)
        ? existingDecisions.audit_events
        : [];

      const rawOverride = dto.math_override;
      const overrideAuditInput: Partial<MathOverrideAudit> | null =
        rawOverride && rawOverride.reason?.trim()
          ? {
              reason: rawOverride.reason.trim(),
              note: rawOverride.note?.trim() || null,
              ...(rawOverride.delta_accepted !== undefined
                ? { delta_accepted: rawOverride.delta_accepted }
                : {}),
              overridden_by: user_email,
              overridden_at: nowIso,
            }
          : null;

      let computedReconciliation: MathReconciliationReport | undefined;
      if (Array.isArray(dto.ticket_items)) {
        computedReconciliation = reconcileMath({
          line_items: dto.ticket_items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            unit_price: item.price,
            total: item.total,
          })),
          taxes: nextTaxes,
          perceptions: nextPerceptions,
          discounts: Array.isArray(dto.discounts) ? dto.discounts : [],
          total: nextTotalAmount,
          currency,
          override: overrideAuditInput,
        });
      }

      const resolvedOverride = computedReconciliation?.override
        ? computedReconciliation.override
        : overrideAuditInput
        ? MathOverrideAuditSchema.safeParse({
            ...overrideAuditInput,
            delta_accepted: overrideAuditInput.delta_accepted ?? 0,
          }).data
        : undefined;

      let nextReviewStatus =
        dto.review_status ?? existing.review_status ?? 'needs_review';
      if (
        computedReconciliation &&
        dto.total_amount !== undefined &&
        computedReconciliation.status === 'mismatch'
      ) {
        nextReviewStatus = 'needs_review';
      }

      const nextReviewDecisions: Record<string, unknown> = {
        ...existingDecisions,
        ...(dto.review_decisions ?? {}),
        ...(resolvedOverride
          ? {
              math_override: resolvedOverride,
              audit_events: [
                ...existingAuditEvents,
                {
                  type: 'math_override',
                  user_id: user_email,
                  delta_accepted: resolvedOverride.delta_accepted,
                  reason: resolvedOverride.reason,
                  note: resolvedOverride.note ?? null,
                  timestamp: resolvedOverride.overridden_at,
                },
              ],
            }
          : dto.math_override === null ||
            computedReconciliation?.status === 'verified'
          ? { math_override: null }
          : {}),
        reviewed_at: nowIso,
        reviewed_by: user_email,
      };

      const nextProvenance: Record<string, unknown> = {
        ...(existing.provenance ?? {}),
        ...(dto.provenance ?? {}),
        ...(computedReconciliation
          ? { math_reconciliation: computedReconciliation }
          : {}),
        ...(validTaxLines !== undefined ? { tax_lines: validTaxLines } : {}),
      };

      await manager.query(
        `UPDATE tickets
         SET supermarket = $2,
             logo_link = COALESCE($3, logo_link),
             address = $4,
             date = $5,
             payment_method = $6,
             tax_id = $7,
             currency = $8,
             category = $9,
             total_amount = $10,
             taxes = $11,
             perceptions = $12,
             review_status = $13,
             review_decisions = $14::jsonb,
             provenance = $15::jsonb,
             revision = revision + 1,
             last_idempotency_key = $16,
             updated_at = now()
         WHERE id = $1`,
        [
          id,
          supermarket,
          logoLink ?? null,
          (dto.address ?? existing.address ?? '').trim(),
          (dto.date ?? existing.date ?? '').trim(),
          (dto.payment_method ?? existing.payment_method ?? '').trim(),
          (dto.tax_id ?? existing.tax_id ?? '').trim(),
          currency,
          (dto.category ?? existing.category ?? '').trim(),
          nextTotalAmount,
          nextTaxes,
          nextPerceptions,
          nextReviewStatus,
          JSON.stringify(nextReviewDecisions),
          JSON.stringify(nextProvenance),
          normalizedKey,
        ],
      );

      if (Array.isArray(dto.ticket_items)) {
        await manager.query(`DELETE FROM ticket_items WHERE ticket_id = $1`, [
          id,
        ]);
        for (const item of dto.ticket_items) {
          const quantity = Number.isFinite(Number(item.quantity))
            ? Number(Number(item.quantity).toFixed(3))
            : 1;
          const total = toMoney(item.total, 0);
          const price =
            item.price !== undefined && item.price !== null
              ? toMoney(item.price, 0)
              : quantity > 0
              ? toMoney(total / quantity, 0)
              : total;
          await manager.query(
            `INSERT INTO ticket_items (name, quantity, price, total, ticket_id)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              (item.name ?? 'Producto').trim() || 'Producto',
              quantity,
              price,
              total,
              id,
            ],
          );
        }
      }

      if (Array.isArray(dto.discounts)) {
        await manager.query(`DELETE FROM discounts WHERE ticket_id = $1`, [id]);
        for (const discount of dto.discounts) {
          await manager.query(
            `INSERT INTO discounts (desc_name, desc_amount, ticket_id)
             VALUES ($1, $2, $3)`,
            [
              (discount.desc_name ?? 'Descuento').trim() || 'Descuento',
              Math.abs(toMoney(discount.desc_amount, 0)),
              id,
            ],
          );
        }
      }

      if (dto.learn_vendor_rule && this.vendorMemory) {
        const learnedTaxId = (dto.tax_id ?? existing.tax_id ?? '').trim();
        const learnedCategory = (
          dto.category ??
          existing.category ??
          ''
        ).trim();
        if (learnedTaxId || supermarket) {
          await this.vendorMemory.createOrUpsert(
            user_email,
            {
              match_tax_id: learnedTaxId || null,
              canonical_vendor_name: supermarket || null,
              default_category: learnedCategory || null,
            },
            manager,
          );
        }
      }
    });

    const updated = await this.findOwnedTicket(id, user_email);
    if (!updated) {
      throw new NotFoundException(`Ticket #${id} not found`);
    }
    return this.toTicketResponse(updated, true);
  }

  async remove(id: string, user_email: string) {
    const ticket = await this.findOwnedTicket(id, user_email);
    if (!ticket) {
      throw new NotFoundException(
        `Ticket #${id} not found or doesn't belong to user`,
      );
    }
    return this.ticketsRepository.remove(ticket);
  }

  private findOwnedTicket(id: string, user_email: string) {
    return this.ticketsRepository.findOne({
      where: {
        id,
        user_email,
      },
    });
  }

  private async toTicketResponse(
    ticket: Ticket,
    includeOriginalExtraction: boolean,
  ) {
    const [ticketItems, discountItems] = await Promise.all([
      this.ticketItemRepository.find({
        where: {
          ticket_id: ticket.id,
        },
        select: ['id', 'name', 'quantity', 'price', 'total'],
      }),
      this.discountRepository.find({
        where: {
          ticket_id: ticket.id,
        },
        select: ['id', 'desc_name', 'desc_amount'],
      }),
    ]);

    const ticketItemsAsNumbers = (ticketItems ?? []).map((item) => ({
      ...item,
      quantity: item.quantity !== null ? Number(item.quantity) : null,
      price: item.price !== null ? toMoney(item.price) : null,
      total: item.total !== null ? toMoney(item.total) : null,
    }));

    const discountItemsAsNumbers = (discountItems ?? []).map((item) => ({
      ...item,
      desc_amount: toMoney(item.desc_amount),
    }));

    const uploadId =
      ticket.receipt_upload_id ??
      UUID_FROM_URL.exec(ticket.og_ticket_url ?? '')?.[1] ??
      null;

    let originalExtraction: unknown = null;
    if (includeOriginalExtraction && uploadId && this.dataSource) {
      const [uploadRow] = await this.dataSource.query<
        Array<{ parse_result: unknown }>
      >(`SELECT parse_result FROM receipt_uploads WHERE id = $1`, [uploadId]);
      originalExtraction = uploadRow?.parse_result ?? null;
    }

    const publicTicket = { ...ticket };
    delete publicTicket.user_email;
    delete publicTicket.last_idempotency_key;

    const provenanceObj = ticket.provenance ?? {};
    const reviewDecisionsObj = ticket.review_decisions ?? {};
    const persistedReport = MathReconciliationReportSchema.safeParse(
      (provenanceObj as { math_reconciliation?: unknown }).math_reconciliation,
    );
    const persistedOverride = MathOverrideAuditSchema.safeParse(
      (reviewDecisionsObj as { math_override?: unknown }).math_override,
    );
    const mathReconciliation = persistedReport.success
      ? persistedReport.data
      : reconcileMath({
          line_items: ticketItemsAsNumbers.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            unit_price: item.price,
            total: item.total,
          })),
          taxes: toMoney(ticket.taxes ?? 0),
          perceptions: toMoney(ticket.perceptions ?? 0),
          discounts: discountItemsAsNumbers,
          total: toMoney(ticket.total_amount ?? 0),
          currency: ticket.currency || 'ARS',
          override: persistedOverride.success ? persistedOverride.data : null,
        });

    return {
      ...publicTicket,
      currency: ticket.currency || 'ARS',
      tax_id: ticket.tax_id ?? '',
      category: ticket.category ?? '',
      taxes: toMoney(ticket.taxes ?? 0),
      perceptions: toMoney(ticket.perceptions ?? 0),
      total_amount: toMoney(ticket.total_amount ?? 0),
      review_status: ticket.review_status || 'needs_review',
      review_decisions: reviewDecisionsObj,
      provenance: provenanceObj,
      math_reconciliation: mathReconciliation,
      receipt_upload_id: uploadId,
      revision: ticket.revision ?? 1,
      ...(includeOriginalExtraction
        ? { original_extraction: originalExtraction }
        : {}),
      ticket_items: ticketItemsAsNumbers,
      discount: {
        desc_items: discountItemsAsNumbers,
        desc_total: discountItemsAsNumbers.reduce(
          (sum, item) => sum + Number(item.desc_amount),
          0,
        ),
      },
    };
  }
}
