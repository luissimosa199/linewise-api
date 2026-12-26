import type { ConfigService } from '@nestjs/config';
import type { GmailInboxService } from './gmail-inbox.service';
import { GmailSyncWorker } from './gmail-sync.worker';
import {
  MailboxApiError,
  MailboxReauthRequiredError,
} from './mailbox-provider.interface';

describe('GmailSyncWorker', () => {
  it('isolates per-tenant failures and backs off rate-limited mailboxes', async () => {
    const syncConnection = jest
      .fn()
      .mockRejectedValueOnce(new MailboxApiError('Rate limited', 429))
      .mockResolvedValueOnce({
        fetched: 1,
        queued: 1,
        skipped: 0,
        no_attachments: 0,
        failed: 0,
      });

    const gmailInbox = {
      listActiveConnections: jest
        .fn()
        .mockResolvedValue([
          { id: 'conn-rate-limited' },
          { id: 'conn-healthy' },
        ]),
      syncConnection,
    } as unknown as GmailInboxService;

    const configService = {
      get: jest.fn(() => 'false'),
    } as unknown as ConfigService;

    const worker = new GmailSyncWorker(gmailInbox, configService);
    const t0 = 1_000_000;

    const firstTick = await worker.runTick(t0);
    expect(firstTick).toEqual({
      processed: 1,
      skippedBackoff: 0,
      failed: 1,
    });

    // Immediately re-running skips the backed-off connection while still processing healthy ones
    syncConnection.mockResolvedValueOnce({
      fetched: 0,
      queued: 0,
      skipped: 0,
      no_attachments: 0,
      failed: 0,
    });
    const secondTick = await worker.runTick(t0 + 5_000);
    expect(secondTick).toEqual({
      processed: 1,
      skippedBackoff: 1,
      failed: 0,
    });

    // After backoff expires, the connection retries; reauth errors clear backoff cleanly
    syncConnection
      .mockRejectedValueOnce(new MailboxReauthRequiredError())
      .mockResolvedValueOnce({
        fetched: 0,
        queued: 0,
        skipped: 0,
        no_attachments: 0,
        failed: 0,
      });
    const thirdTick = await worker.runTick(t0 + 61_000);
    expect(thirdTick).toEqual({
      processed: 1,
      skippedBackoff: 0,
      failed: 1,
    });
  });
});
