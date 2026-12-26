import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ReceiptUploadsModule } from '../../receipt-uploads/receipt-uploads.module';
import { CredentialVaultModule } from '../../vault/credential-vault.module';
import { GmailClientService } from './gmail-client.service';
import { GmailInboxController } from './gmail-inbox.controller';
import { GmailInboxService, MAILBOX_PROVIDER } from './gmail-inbox.service';
import { GmailSyncWorker } from './gmail-sync.worker';

@Module({
  imports: [ConfigModule, CredentialVaultModule, ReceiptUploadsModule],
  controllers: [GmailInboxController],
  providers: [
    GmailClientService,
    { provide: MAILBOX_PROVIDER, useExisting: GmailClientService },
    GmailInboxService,
    GmailSyncWorker,
  ],
  exports: [GmailInboxService, GmailSyncWorker],
})
export class GmailInboxModule {}
