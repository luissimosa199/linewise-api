import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OAuthService } from './oauth.service';

const OAUTH_STATE_COOKIE = 'lw_oauth_state';
const REFRESH_TOKEN_COOKIE = 'lw_refresh_token';
const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function parseCookieHeader(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

@Controller('auth')
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('oauth/:provider/start')
  start(
    @Param('provider') provider: string,
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ) {
    const result = this.oauth.startAuth(provider);
    res.cookie(OAUTH_STATE_COOKIE, result.state, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: result.cookieMaxAgeMs,
      path: '/auth/oauth',
    });
    if (format === 'json') {
      return res.json({ authUrl: result.authUrl, provider: result.provider });
    }
    return res.redirect(result.authUrl);
  }

  @Get('oauth/:provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const stateCookie = parseCookieHeader(
      req.headers.cookie,
      OAUTH_STATE_COOKIE,
    );
    res.clearCookie(OAUTH_STATE_COOKIE, { path: '/auth/oauth' });

    const session = await this.oauth.handleCallback({
      provider,
      code,
      state,
      stateCookie,
    });
    res.cookie(REFRESH_TOKEN_COOKIE, session.refresh_token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: REFRESH_COOKIE_MAX_AGE_MS,
      path: '/auth',
    });
    return {
      provider: session.provider,
      access_token: session.access_token,
      user: session.user,
    };
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Req() req: Request,
    @Body() body: { refresh_token?: string } | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const cookieToken = parseCookieHeader(
      req.headers.cookie,
      REFRESH_TOKEN_COOKIE,
    );
    const rawToken = cookieToken ?? body?.refresh_token;
    const rotated = await this.oauth.rotateRefreshToken(rawToken);
    res.cookie(REFRESH_TOKEN_COOKIE, rotated.refresh_token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: REFRESH_COOKIE_MAX_AGE_MS,
      path: '/auth',
    });
    if (cookieToken) {
      return { access_token: rotated.access_token };
    }
    return {
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
    };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(
    @Req() req: Request,
    @Body() body: { refresh_token?: string } | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rawToken =
      parseCookieHeader(req.headers.cookie, REFRESH_TOKEN_COOKIE) ??
      body?.refresh_token;
    await this.oauth.revokeRefreshToken(rawToken);
    res.clearCookie(REFRESH_TOKEN_COOKIE, { path: '/auth' });
    return { ok: true };
  }
}
