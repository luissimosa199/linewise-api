import { Module } from '@nestjs/common';
import { CredentialVaultService } from './credential-vault.service';

@Module({
  providers: [CredentialVaultService],
  exports: [CredentialVaultService],
})
export class CredentialVaultModule {}
