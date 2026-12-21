import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Request,
  UseGuards,
} from '@nestjs/common';
import { type BulkReviewDto, TicketsService } from './tickets.service';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';

@UseGuards(JwtAuthGuard)
@Controller('tickets')
export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  @Get()
  findAll(@Request() req) {
    const rawPage = Number(req.query.page ?? 1);
    const rawLimit = Number(req.query.limit ?? 10);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit =
      Number.isSafeInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, 100)
        : 10;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const status =
      typeof req.query.status === 'string' ? req.query.status : undefined;
    const source =
      typeof req.query.source === 'string' ? req.query.source : undefined;
    const currency =
      typeof req.query.currency === 'string' ? req.query.currency : undefined;
    const sort =
      typeof req.query.sort === 'string' ? req.query.sort : undefined;
    const hasOptions = Boolean(q || status || source || currency || sort);
    return hasOptions
      ? this.ticketsService.findAll(req.user.username, page, limit, {
          q,
          status,
          source,
          currency,
          sort,
        })
      : this.ticketsService.findAll(req.user.username, page, limit);
  }

  @Get(':id')
  findOne(@Request() req, @Param('id') id: string) {
    return this.ticketsService.findOne(id, req.user.username);
  }

  @Patch('bulk-review')
  bulkReview(@Request() req, @Body() body: BulkReviewDto) {
    return this.ticketsService.bulkReview(req.user.username, body);
  }

  @Patch(':id')
  update(
    @Request() req,
    @Param('id') id: string,
    @Body() updateTicketDto: UpdateTicketDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.ticketsService.update(
      id,
      req.user.username,
      updateTicketDto,
      idempotencyKey,
    );
  }

  @Delete(':id')
  remove(@Request() req, @Param('id') id: string) {
    return this.ticketsService.remove(id, req.user.username);
  }
}
