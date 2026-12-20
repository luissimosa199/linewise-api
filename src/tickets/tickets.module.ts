import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { Discount, Ticket, TicketItem } from './entities/ticket.entity';
import { VendorMemoryModule } from '../vendor-memory/vendor-memory.module';

@Module({
  controllers: [TicketsController],
  imports: [
    TypeOrmModule.forFeature([Ticket, TicketItem, Discount]),
    VendorMemoryModule,
  ],
  providers: [TicketsService],
})
export class TicketsModule {}
