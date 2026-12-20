import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  type CreateVendorRuleDto,
  type UpdateVendorRuleDto,
  VendorMemoryService,
} from './vendor-memory.service';

@UseGuards(JwtAuthGuard)
@Controller('vendor-rules')
export class VendorMemoryController {
  constructor(private readonly vendorMemory: VendorMemoryService) {}

  @Get()
  list(@Request() req) {
    return this.vendorMemory.list(req.user.username);
  }

  @Post()
  async create(@Request() req, @Body() body: CreateVendorRuleDto) {
    const { rule, updatedTickets } = await this.vendorMemory.createOrUpsert(
      req.user.username,
      body ?? {},
    );
    return { ...rule, updated_tickets: updatedTickets };
  }

  @Patch(':id')
  async update(
    @Request() req,
    @Param('id') id: string,
    @Body() body: UpdateVendorRuleDto,
  ) {
    const { rule, updatedTickets } = await this.vendorMemory.update(
      id,
      req.user.username,
      body ?? {},
    );
    return { ...rule, updated_tickets: updatedTickets };
  }

  @Delete(':id')
  remove(@Request() req, @Param('id') id: string) {
    return this.vendorMemory.remove(id, req.user.username);
  }

  @Post('learn-from-ticket/:ticketId')
  async learnFromTicket(
    @Request() req,
    @Param('ticketId') ticketId: string,
    @Body() body?: Partial<CreateVendorRuleDto>,
  ) {
    const { rule, updatedTickets } = await this.vendorMemory.learnFromTicket(
      req.user.username,
      ticketId,
      body,
    );
    return { ...rule, updated_tickets: updatedTickets };
  }
}
