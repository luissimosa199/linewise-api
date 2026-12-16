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
import { TicketsService } from './tickets.service';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';

@UseGuards(JwtAuthGuard)
@Controller('tickets')
export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  @Get()
  findAll(@Request() req) {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 10);
    return this.ticketsService.findAll(req.user.username, page, limit);
  }

  @Get(':id')
  findOne(@Request() req, @Param('id') id: string) {
    return this.ticketsService.findOne(id, req.user.username);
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
