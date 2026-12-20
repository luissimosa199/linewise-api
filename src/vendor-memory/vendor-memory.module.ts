import { Module } from '@nestjs/common';
import { VendorMemoryController } from './vendor-memory.controller';
import { VendorMemoryService } from './vendor-memory.service';

@Module({
  controllers: [VendorMemoryController],
  providers: [VendorMemoryService],
  exports: [VendorMemoryService],
})
export class VendorMemoryModule {}
