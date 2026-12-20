import {
  Body,
  Controller,
  Get,
  Header,
  Patch,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import {
  InboundEmailService,
  type UpdateInboundEmailConfigInput,
} from './inbound-email.service';

@UseGuards(JwtAuthGuard)
@Controller('channels/email')
export class InboundEmailController {
  constructor(private readonly inboundEmail: InboundEmailService) {}

  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  getConfig(@Request() req) {
    return this.inboundEmail.getOrCreateConfig(req.user.username);
  }

  @Patch('config')
  updateConfig(@Request() req, @Body() body: UpdateInboundEmailConfigInput) {
    return this.inboundEmail.updateConfig(req.user.username, body ?? {});
  }

  @Get('logs')
  @Header('Cache-Control', 'private, no-store')
  listLogs(@Request() req, @Query('limit') limit?: string) {
    return this.inboundEmail.listLogs(
      req.user.username,
      limit ? Number(limit) : 25,
    );
  }
}
