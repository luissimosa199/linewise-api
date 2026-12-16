import {
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Discount, Ticket, TicketItem } from './entities/ticket.entity';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { SupermarketUtils } from 'src/utilities/supermarket.util';

const UUID_FROM_URL = /^receipt-upload:([0-9a-f-]+)$/i;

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
  ) {}

  async findAll(username: string, page: number, limit: number) {
    try {
      const [rawTicket, totalCount] = await this.ticketsRepository.findAndCount(
        {
          where: {
            user_email: username,
          },
          order: {
            date: 'DESC',
            // A purchase date can span pages. Break ties with a unique key.
            id: 'DESC',
          },
          skip: (page - 1) * limit,
          take: limit,
        },
      );

      if (!rawTicket || rawTicket.length === 0) {
        return {
          message: 'This user has no tickets yet.',
          status: HttpStatus.NO_CONTENT,
        };
      }

      const tickets = await Promise.all(
        rawTicket.map((ticket) => this.toTicketResponse(ticket, false)),
      );

      return {
        tickets,
        total: totalCount,
        page,
        limit,
      };
    } catch {
      throw new InternalServerErrorException('Error retrieving tickets.');
    }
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

      const rawSupermarket = (dto.supermarket ?? existing.supermarket ?? '').trim();
      const matchedSupermarket = rawSupermarket
        ? SupermarketUtils.getSupermarketFromName(rawSupermarket)
        : undefined;
      const supermarket = rawSupermarket || existing.supermarket || 'OTRO';
      const logoLink = matchedSupermarket
        ? SupermarketUtils.getLogo(matchedSupermarket) ?? ''
        : undefined;

      const currency = (dto.currency ?? existing.currency ?? 'ARS')
        .trim()
        .toUpperCase()
        .slice(0, 8) || 'ARS';

      const nextReviewDecisions = {
        ...(existing.review_decisions ?? {}),
        ...(dto.review_decisions ?? {}),
        reviewed_at: new Date().toISOString(),
        reviewed_by: user_email,
      };

      const nextProvenance = {
        ...(existing.provenance ?? {}),
        ...(dto.provenance ?? {}),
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
          dto.total_amount !== undefined
            ? toMoney(dto.total_amount)
            : toMoney(existing.total_amount),
          dto.taxes !== undefined ? toMoney(dto.taxes) : toMoney(existing.taxes),
          dto.perceptions !== undefined
            ? toMoney(dto.perceptions)
            : toMoney(existing.perceptions),
          dto.review_status ?? existing.review_status ?? 'needs_review',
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

    return {
      ...publicTicket,
      currency: ticket.currency || 'ARS',
      tax_id: ticket.tax_id ?? '',
      category: ticket.category ?? '',
      taxes: toMoney(ticket.taxes ?? 0),
      perceptions: toMoney(ticket.perceptions ?? 0),
      total_amount: toMoney(ticket.total_amount ?? 0),
      review_status: ticket.review_status || 'needs_review',
      review_decisions: ticket.review_decisions ?? {},
      provenance: ticket.provenance ?? {},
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
