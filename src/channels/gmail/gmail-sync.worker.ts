import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GmailInboxService } from './gmail-inbox.service';
import {
  MailboxApiError,
  MailboxReauthRequiredError,
} from './mailbox-provider.interface';

const DEFAULT_SYNC_INTERVAL_MS = 300_000;
const MIN_SYNC_INTERVAL_MS = 30_000;
const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

@Injectable()
export class GmailSyncWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GmailSyncWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private readonly backoffState = new Map<
    string,
    { attempts: number; nextRetryAt: number }
  >();

  constructor(
    private readonly gmailInbox: GmailInboxService,
    private readonly configService: ConfigService,
  ) {}

  isEnabled(): boolean {
    const raw = (
      this.configService.get<string>('GMAIL_SYNC_ENABLED') ??
      process.env.GMAIL_SYNC_ENABLED ??
      'false'
    )
      .trim()
      .toLowerCase();
    return raw === 'true';
  }

  getIntervalMs(): number {
    const raw = Number(
      this.configService.get<string>('GMAIL_SYNC_INTERVAL_MS') ??
        process.env.GMAIL_SYNC_INTERVAL_MS ??
        DEFAULT_SYNC_INTERVAL_MS,
    );
    if (!Number.isFinite(raw) || raw < MIN_SYNC_INTERVAL_MS) {
      return DEFAULT_SYNC_INTERVAL_MS;
    }
    return Math.floor(raw);
  }

  onModuleInit(): void {
    if (!this.isEnabled()) {
      return;
    }
    const intervalMs = this.getIntervalMs();
    this.timer = setInterval(() => {
      void this.runTick();
    }, intervalMs);
    this.timer.unref?.();
    this.logger.log(`Gmail sync worker started (interval: ${intervalMs}ms).`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runTick(nowMs = Date.now()): Promise<{
    processed: number;
    skippedBackoff: number;
    failed: number;
  }> {
    if (this.isRunning) {
      return { processed: 0, skippedBackoff: 0, failed: 0 };
    }
    this.isRunning = true;
    let processed = 0;
    let skippedBackoff = 0;
    let failed = 0;

    try {
      const connections = await this.gmailInbox.listActiveConnections();
      for (const conn of connections) {
        const backoff = this.backoffState.get(conn.id);
        if (backoff && nowMs < backoff.nextRetryAt) {
          skippedBackoff++;
          continue;
        }
        try {
          await this.gmailInbox.syncConnection(conn.id);
          this.backoffState.delete(conn.id);
          processed++;
        } catch (err) {
          failed++;
          if (err instanceof MailboxReauthRequiredError) {
            this.backoffState.delete(conn.id);
            this.logger.warn(
              `Paused Gmail sync for connection ${conn.id}: reauth required.`,
            );
            continue;
          }
          const shouldBackoff =
            !(err instanceof MailboxApiError) ||
            err.statusCode === 429 ||
            err.statusCode >= 500;
          if (shouldBackoff) {
            const nextAttempts = (backoff?.attempts ?? 0) + 1;
            const delay = Math.min(
              MAX_BACKOFF_MS,
              BASE_BACKOFF_MS * Math.pow(2, nextAttempts - 1),
            );
            this.backoffState.set(conn.id, {
              attempts: nextAttempts,
              nextRetryAt: nowMs + delay,
            });
          }
          this.logger.warn(`Gmail sync tick failed for connection ${conn.id}.`);
        }
      }
      return { processed, skippedBackoff, failed };
    } finally {
      this.isRunning = false;
    }
  }
}
