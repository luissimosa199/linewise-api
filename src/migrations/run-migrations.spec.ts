import * as path from 'path';
import { listMigrationFiles, shouldRunMigrations } from './run-migrations';

describe('run-migrations', () => {
  it('runs automatically in production, opts in on staging, and skips previews', () => {
    expect(shouldRunMigrations({ NODE_ENV: 'production' })).toBe(true);
    expect(
      shouldRunMigrations({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }),
    ).toBe(false);
    expect(shouldRunMigrations({ NODE_ENV: 'development' })).toBe(false);
    expect(
      shouldRunMigrations({ NODE_ENV: 'staging', RUN_MIGRATIONS: 'true' }),
    ).toBe(true);
    expect(
      shouldRunMigrations({ NODE_ENV: 'production', RUN_MIGRATIONS: 'false' }),
    ).toBe(false);
  });

  it('orders dependency migrations before reviewed_bills.sql', () => {
    const dir = path.resolve(process.cwd(), 'migrations');
    const files = listMigrationFiles(dir);
    expect(files.indexOf('receipt_uploads.sql')).toBeLessThan(
      files.indexOf('receipt_ticket_link.sql'),
    );
    expect(files.indexOf('receipt_ticket_link.sql')).toBeLessThan(
      files.indexOf('reviewed_bills.sql'),
    );
  });
});
