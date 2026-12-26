import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TicketsModule } from './tickets/tickets.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ItemsModule } from './items/items.module';
import { FetchHtmlController } from './fetch-html/fetch-html.controller';
import { HttpModule } from '@nestjs/axios';
import { FetchHtmlService } from './fetch-html/fetch-html.service';
import { StatsModule } from './stats/stats.module';
import { HtmlToMarkdownModule } from './html-to-markdown/html-to-markdown.module';

import { InboundEmailModule } from './channels/email/inbound-email.module';
import { GmailInboxModule } from './channels/gmail/gmail-inbox.module';
import { ReceiptUploadsModule } from './receipt-uploads/receipt-uploads.module';
import { SchemasModule } from './schemas/schemas.module';
import { VendorMemoryModule } from './vendor-memory/vendor-memory.module';
import { CredentialVaultModule } from './vault/credential-vault.module';

@Module({
  imports: [
    TicketsModule,
    ConfigModule.forRoot({ envFilePath: ['.env.local', '.env'] }),
    CredentialVaultModule,
    InboundEmailModule,
    GmailInboxModule,
    ReceiptUploadsModule,
    SchemasModule,
    VendorMemoryModule,
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        host: configService.get<string>('PG_HOST'),
        port: configService.get<number>('PG_PORT'),
        username: configService.get<string>('PG_USERNAME'),
        password: configService.get<string>('PG_PASSWORD'),
        database: configService.get<string>('PG_DATABASE'),
        entities: [__dirname + '/**/*.entity{.ts,.js}'],
        synchronize: false,
        // process.env.NODE_ENV === 'production' ? false : true,
        ssl: {
          rejectUnauthorized: true,
          // process.env.NODE_ENV === 'production' ? false : true,
        },
      }),
      inject: [ConfigService],
    }),
    AuthModule,
    UsersModule,
    ItemsModule,
    HttpModule,
    StatsModule,
    HtmlToMarkdownModule,
  ],
  controllers: [AppController, FetchHtmlController],
  providers: [AppService, FetchHtmlService],
})
export class AppModule {}
