import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { Discount, Ticket, TicketItem } from './entities/ticket.entity';

@Module({
  controllers: [TicketsController],
  imports: [TypeOrmModule.forFeature([Ticket, TicketItem, Discount])],
  providers: [TicketsService],
})
export class TicketsModule {}
