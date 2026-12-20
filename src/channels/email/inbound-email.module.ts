import { Module } from '@nestjs/common';
import { ReceiptUploadsModule } from '../../receipt-uploads/receipt-uploads.module';
import { InboundEmailController } from './inbound-email.controller';
import { InboundEmailService } from './inbound-email.service';
import { ResendWebhookController } from './resend-webhook.controller';

@Module({
  imports: [ReceiptUploadsModule],
  controllers: [InboundEmailController, ResendWebhookController],
  providers: [InboundEmailService],
  exports: [InboundEmailService],
})
export class InboundEmailModule {}
