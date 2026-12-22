import { Module } from '@nestjs/common';
import { VendorMemoryModule } from '../vendor-memory/vendor-memory.module';
import { DedupGuardService } from './dedup-guard.service';
import { ReceiptUploadsController } from './receipt-uploads.controller';
import { ReceiptUploadsService } from './receipt-uploads.service';

@Module({
  imports: [VendorMemoryModule],
  controllers: [ReceiptUploadsController],
  providers: [DedupGuardService, ReceiptUploadsService],
  exports: [ReceiptUploadsService, DedupGuardService],
})
export class ReceiptUploadsModule {}
