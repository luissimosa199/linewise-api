import {
  Controller,
  Post,
  UseGuards,
  Request,
  Get,
  Body,
  ValidationPipe,
  ConflictException,
  HttpCode,
} from '@nestjs/common';
import { LocalAuthGuard } from './auth/local-auth.guard';
import { AuthService } from './auth/auth.service';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { PasswordResetService } from './auth/password-reset.service';
import { CreateUserDto } from './users/dto/create-user.dto';
import { UsersService } from './users/users.service';

@Controller()
export class AppController {
  constructor(
    private authService: AuthService,
    private usersService: UsersService,
    private passwordResetService: PasswordResetService,
  ) {}

  @UseGuards(LocalAuthGuard)
  @Post('auth/login')
  async login(@Request() req) {
    return this.authService.login(req.user.email, req.body.password);
  }

  @UseGuards(JwtAuthGuard)
  @Get('profile')
  getProfile(@Request() req) {
    return req.user;
  }

  @Post('auth/register')
  async register(@Body(new ValidationPipe()) createUserDto: CreateUserDto) {
    const existingUser = await this.usersService.findOne(createUserDto.email);
    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    return this.usersService.createOne(createUserDto);
  }

  @Post('auth/forgot-password')
  @HttpCode(200)
  forgotPassword(@Body() body: { email?: string; locale?: string }) {
    return this.passwordResetService.requestPasswordReset(
      body?.email ?? '',
      body?.locale,
    );
  }

  @Post('auth/reset-password')
  @HttpCode(200)
  resetPassword(@Body() body: { token?: string; password?: string }) {
    return this.passwordResetService.resetPassword(
      body?.token ?? '',
      body?.password ?? '',
    );
  }
}
