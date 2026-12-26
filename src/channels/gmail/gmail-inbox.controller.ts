import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Patch,
  Post,
  Query,
  Req,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest, Response } from 'express';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { parseCookieHeader } from '../../auth/oauth/oauth.controller';
import {
  GmailInboxService,
  type UpdateGmailConfigInput,
} from './gmail-inbox.service';

const GMAIL_OAUTH_STATE_COOKIE = 'lw_gmail_oauth_state';

@Controller('channels/gmail')
export class GmailInboxController {
  constructor(private readonly gmailInbox: GmailInboxService) {}

  @UseGuards(JwtAuthGuard)
  @Get('oauth/start')
  @Header('Cache-Control', 'private, no-store')
  startOAuth(
    @Request() req,
    @Query('scope') scope: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = this.gmailInbox.startOAuth(req.user.username, {
      upgradeModify: scope === 'modify',
    });
    res.cookie(GMAIL_OAUTH_STATE_COOKIE, result.state, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: result.cookieMaxAgeMs,
      path: '/channels/gmail/oauth',
    });
    return { authUrl: result.authUrl };
  }

  @Get('oauth/callback')
  async oauthCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() req: ExpressRequest,
    @Res() res: Response,
  ) {
    const stateCookie = parseCookieHeader(
      req.headers.cookie,
      GMAIL_OAUTH_STATE_COOKIE,
    );
    res.clearCookie(GMAIL_OAUTH_STATE_COOKIE, {
      path: '/channels/gmail/oauth',
    });
    const outcome = await this.gmailInbox.handleOAuthCallback({
      code,
      state,
      stateCookie,
      error,
    });
    return res.redirect(outcome.redirectUrl);
  }

  @UseGuards(JwtAuthGuard)
  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  getConfig(@Request() req) {
    return this.gmailInbox.getConfig(req.user.username);
  }

  @UseGuards(JwtAuthGuard)
  @Get('labels')
  @Header('Cache-Control', 'private, no-store')
  listLabels(@Request() req) {
    return this.gmailInbox.listLabels(req.user.username);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('config')
  updateConfig(@Request() req, @Body() body: UpdateGmailConfigInput) {
    return this.gmailInbox.updateConfig(req.user.username, body ?? {});
  }

  @UseGuards(JwtAuthGuard)
  @Post('sync')
  @HttpCode(200)
  syncNow(@Request() req) {
    return this.gmailInbox.syncForUser(req.user.username, { manual: true });
  }

  @UseGuards(JwtAuthGuard)
  @Get('logs')
  @Header('Cache-Control', 'private, no-store')
  listLogs(@Request() req, @Query('limit') limit?: string) {
    return this.gmailInbox.listLogs(
      req.user.username,
      limit ? Number(limit) : 25,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Delete('connection')
  disconnect(@Request() req) {
    return this.gmailInbox.disconnect(req.user.username);
  }
}
