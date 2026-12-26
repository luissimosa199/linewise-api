import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';

export const ORDERED_MIGRATIONS = [
  'receipt_uploads.sql',
  'receipt_inference.sql',
  'receipt_user_email.sql',
  'receipt_ticket_link.sql',
  'reviewed_bills.sql',
  'vendor_memory_rules.sql',
  'custom_schemas.sql',
  'inbound_email_channel.sql',
  'password_reset_tokens.sql',
  'deduplication_guard.sql',
  'oauth_and_credential_vault.sql',
  'gmail_inbox_channel.sql',
];

export const ADVISORY_LOCK_KEY = 40928173;

export interface MigrationClient {
  connect(): Promise<void>;
  query<T extends Record<string, any> = any>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}

export interface MigrationOptions {
  migrationsDir?: string;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  client?: MigrationClient;
}

export function computeMigrationChecksum(sql: string): string {
  // Normalize CRLF so Windows and Linux compute identical SHA-256 checksums.
  const normalized = sql.replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function computeLegacyCrlfChecksum(sql: string): string {
  // Matches checksums recorded from Windows CRLF checkouts prior to LF normalization.
  const crlf = sql.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  return createHash('sha256').update(crlf, 'utf8').digest('hex');
}

export function shouldRunMigrations(
  env: NodeJS.ProcessEnv = process.env,
  force = false,
): boolean {
  if (force) return true;
  if (env.VERCEL_ENV === 'preview') return false;
  if (env.RUN_MIGRATIONS === 'false') return false;
  if (env.VERCEL_ENV === 'staging' || env.NODE_ENV === 'staging') {
    return env.RUN_MIGRATIONS === 'true';
  }
  if (env.RUN_MIGRATIONS === 'true') return true;
  return env.VERCEL_ENV === 'production' || env.NODE_ENV === 'production';
}

export function listMigrationFiles(migrationsDir: string): string[] {
  const entries = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'));
  const known = ORDERED_MIGRATIONS.filter((file) => entries.includes(file));
  const extra = entries
    .filter((file) => !ORDERED_MIGRATIONS.includes(file))
    .sort();
  return [...known, ...extra];
}

async function isLegacyMigrationAlreadyApplied(
  client: MigrationClient,
  filename: string,
): Promise<boolean> {
  if (filename === 'receipt_uploads.sql') {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'receipt_uploads'
       ) AS exists`,
    );
    return Boolean(res.rows[0]?.exists);
  }
  if (filename === 'receipt_inference.sql') {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'receipt_uploads' AND column_name = 'parse_result'
       ) AS exists`,
    );
    return Boolean(res.rows[0]?.exists);
  }
  if (filename === 'receipt_user_email.sql') {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'receipt_uploads' AND column_name = 'user_email'
       ) AS exists`,
    );
    return Boolean(res.rows[0]?.exists);
  }
  if (filename === 'receipt_ticket_link.sql') {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'receipt_uploads' AND column_name = 'ticket_id'
       ) AS exists`,
    );
    return Boolean(res.rows[0]?.exists);
  }
  return false;
}

export async function runMigrations(
  options: MigrationOptions = {},
): Promise<{ applied: string[]; skipped: string[] }> {
  const env = options.env ?? process.env;
  const migrationsDir =
    options.migrationsDir ?? path.resolve(process.cwd(), 'migrations');

  if (!shouldRunMigrations(env, options.force)) {
    return { applied: [], skipped: [] };
  }

  const ssl =
    env.PG_SSL === 'false'
      ? false
      : { rejectUnauthorized: env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' };

  const client: MigrationClient =
    options.client ??
    new Client(
      !env.PG_HOST && env.DATABASE_URL
        ? { connectionString: env.DATABASE_URL, ssl }
        : {
            host: env.PG_HOST,
            port: env.PG_PORT ? Number(env.PG_PORT) : 5432,
            user: env.PG_USERNAME,
            password: env.PG_PASSWORD,
            database: env.PG_DATABASE,
            ssl,
          },
    );

  await client.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = listMigrationFiles(migrationsDir);
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const checksum = computeMigrationChecksum(sql);

      const existing = await client.query<{ checksum: string }>(
        'SELECT checksum FROM schema_migrations WHERE id = $1',
        [file],
      );
      if (existing.rows.length > 0) {
        const recordedChecksum = existing.rows[0].checksum;
        if (recordedChecksum !== checksum) {
          if (recordedChecksum === computeLegacyCrlfChecksum(sql)) {
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE id = $1',
              [file, checksum],
            );
          } else {
            throw new Error(
              `Checksum mismatch for applied migration "${file}": expected ${recordedChecksum}, got ${checksum}. Do not edit already-applied migrations; add a new migration file instead.`,
            );
          }
        }
        skipped.push(file);
        continue;
      }

      if (await isLegacyMigrationAlreadyApplied(client, file)) {
        await client.query(
          'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
          [file, checksum],
        );
        skipped.push(file);
        continue;
      }

      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [file, checksum],
      );
      applied.push(file);
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
    } catch {
      // Connection may already be closed
    }
    await client.end();
  }
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  if (!shouldRunMigrations(process.env, force)) {
    console.log('Migrations skipped for current environment.');
  } else {
    runMigrations({ force })
      .then(({ applied, skipped }) => {
        console.log(
          `Migrations complete. Applied: ${applied.length}, Skipped: ${skipped.length}`,
        );
      })
      .catch((err) => {
        console.error('Migration failed:', err);
        process.exit(1);
      });
  }
}
