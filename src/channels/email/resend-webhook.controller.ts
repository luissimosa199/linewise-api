import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { InboundEmailService } from './inbound-email.service';

@Controller('webhooks/resend')
export class ResendWebhookController {
  constructor(private readonly inboundEmail: InboundEmailService) {}

  @Post('inbound')
  @HttpCode(200)
  receiveInbound(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') svixId?: string,
    @Headers('svix-timestamp') svixTimestamp?: string,
    @Headers('svix-signature') svixSignature?: string,
  ) {
    const rawPayload = req.rawBody
      ? req.rawBody.toString('utf8')
      : typeof req.body === 'string'
      ? req.body
      : '';
    if (!rawPayload) {
      throw new BadRequestException('Missing raw webhook payload.');
    }

    return this.inboundEmail.handleResendWebhook(rawPayload, {
      id: svixId,
      timestamp: svixTimestamp,
      signature: svixSignature,
    });
  }
}
