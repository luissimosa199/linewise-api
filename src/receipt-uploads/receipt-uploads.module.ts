import { Module } from '@nestjs/common';
import { VendorMemoryModule } from '../vendor-memory/vendor-memory.module';
import { ReceiptUploadsController } from './receipt-uploads.controller';
import { ReceiptUploadsService } from './receipt-uploads.service';

@Module({
  imports: [VendorMemoryModule],
  controllers: [ReceiptUploadsController],
  providers: [ReceiptUploadsService],
  exports: [ReceiptUploadsService],
})
export class ReceiptUploadsModule {}
