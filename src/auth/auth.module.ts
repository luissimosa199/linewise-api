import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UsersModule } from 'src/users/users.module';
import { PassportModule } from '@nestjs/passport';
import { LocalStrategy } from './local.strategy';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtStrategy } from './jwt.strategy';
import { PasswordResetService } from './password-reset.service';
import { CredentialVaultModule } from '../vault/credential-vault.module';
import { OAuthController } from './oauth/oauth.controller';
import { OAuthService } from './oauth/oauth.service';

@Module({
  controllers: [OAuthController],
  providers: [
    AuthService,
    LocalStrategy,
    JwtStrategy,
    PasswordResetService,
    OAuthService,
  ],
  exports: [AuthService, PasswordResetService, OAuthService],
  imports: [
    UsersModule,
    PassportModule,
    ConfigModule,
    CredentialVaultModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get<string>('SECRET'),
        signOptions: { expiresIn: '30 days' },
      }),
      inject: [ConfigService],
    }),
  ],
})
export class AuthModule {}
