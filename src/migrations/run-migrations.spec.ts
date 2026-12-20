import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ADVISORY_LOCK_KEY,
  ORDERED_MIGRATIONS,
  computeLegacyCrlfChecksum,
  computeMigrationChecksum,
  listMigrationFiles,
  runMigrations,
  shouldRunMigrations,
  type MigrationClient,
} from './run-migrations';

interface MockDbState {
  migrations: Map<string, string>;
  legacyApplied: Set<string>;
  failOnSql?: RegExp;
}

function createMockClient(state?: Partial<MockDbState>) {
  const db: MockDbState = {
    migrations: state?.migrations ?? new Map<string, string>(),
    legacyApplied: state?.legacyApplied ?? new Set<string>(),
    failOnSql: state?.failOnSql,
  };
  const executedSql: string[] = [];
  const locks: number[] = [];
  const unlocks: number[] = [];
  let connected = false;
  let ended = false;

  const client: MigrationClient = {
    async connect() {
      connected = true;
    },
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('pg_advisory_lock')) {
        locks.push(Number(params?.[0]));
        return { rows: [] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        unlocks.push(Number(params?.[0]));
        return { rows: [] };
      }
      if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) {
        return { rows: [] };
      }
      if (sql.startsWith('SELECT checksum FROM schema_migrations')) {
        const id = String(params?.[0]);
        const checksum = db.migrations.get(id);
        return { rows: checksum ? [{ checksum }] : [] };
      }
      if (sql.startsWith('INSERT INTO schema_migrations')) {
        const id = String(params?.[0]);
        const checksum = String(params?.[1]);
        if (!db.migrations.has(id)) {
          db.migrations.set(id, checksum);
        }
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE schema_migrations SET checksum = $2')) {
        const id = String(params?.[0]);
        const checksum = String(params?.[1]);
        if (db.migrations.has(id)) {
          db.migrations.set(id, checksum);
        }
        return { rows: [] };
      }
      if (sql.includes('information_schema.tables')) {
        return {
          rows: [{ exists: db.legacyApplied.has('receipt_uploads.sql') }],
        };
      }
      if (sql.includes("column_name = 'parse_result'")) {
        return {
          rows: [{ exists: db.legacyApplied.has('receipt_inference.sql') }],
        };
      }
      if (sql.includes("column_name = 'user_email'")) {
        return {
          rows: [{ exists: db.legacyApplied.has('receipt_user_email.sql') }],
        };
      }
      if (sql.includes("column_name = 'ticket_id'")) {
        return {
          rows: [{ exists: db.legacyApplied.has('receipt_ticket_link.sql') }],
        };
      }

      if (db.failOnSql && db.failOnSql.test(sql)) {
        throw new Error('Transient SQL execution error');
      }
      executedSql.push(sql);
      return { rows: [] };
    },
    async end() {
      ended = true;
    },
  };

  return {
    client,
    db,
    executedSql,
    locks,
    unlocks,
    wasConnected: () => connected,
    wasEnded: () => ended,
  };
}

describe('run-migrations', () => {
  const tempDirs: string[] = [];

  function makeTempMigrationsDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linewise-migrations-'));
    tempDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('shouldRunMigrations environment matrix', () => {
    it('runs automatically in production unless explicitly disabled', () => {
      expect(shouldRunMigrations({ NODE_ENV: 'production' })).toBe(true);
      expect(shouldRunMigrations({ VERCEL_ENV: 'production' })).toBe(true);
      expect(
        shouldRunMigrations({
          NODE_ENV: 'production',
          VERCEL_ENV: 'production',
        }),
      ).toBe(true);
      expect(
        shouldRunMigrations({
          NODE_ENV: 'production',
          RUN_MIGRATIONS: 'false',
        }),
      ).toBe(false);
      expect(
        shouldRunMigrations({
          VERCEL_ENV: 'production',
          RUN_MIGRATIONS: 'false',
        }),
      ).toBe(false);
    });

    it('always skips preview builds unless forced via CLI', () => {
      expect(shouldRunMigrations({ VERCEL_ENV: 'preview' })).toBe(false);
      expect(
        shouldRunMigrations({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }),
      ).toBe(false);
      expect(
        shouldRunMigrations({
          NODE_ENV: 'production',
          VERCEL_ENV: 'preview',
          RUN_MIGRATIONS: 'true',
        }),
      ).toBe(false);
      expect(
        shouldRunMigrations(
          { NODE_ENV: 'production', VERCEL_ENV: 'preview' },
          true,
        ),
      ).toBe(true);
    });

    it('skips staging by default and runs only when RUN_MIGRATIONS=true', () => {
      expect(shouldRunMigrations({ NODE_ENV: 'staging' })).toBe(false);
      expect(shouldRunMigrations({ VERCEL_ENV: 'staging' })).toBe(false);
      expect(
        shouldRunMigrations({ NODE_ENV: 'production', VERCEL_ENV: 'staging' }),
      ).toBe(false);
      expect(
        shouldRunMigrations({ NODE_ENV: 'staging', RUN_MIGRATIONS: 'true' }),
      ).toBe(true);
      expect(
        shouldRunMigrations({ VERCEL_ENV: 'staging', RUN_MIGRATIONS: 'true' }),
      ).toBe(true);
      expect(
        shouldRunMigrations({
          NODE_ENV: 'production',
          VERCEL_ENV: 'staging',
          RUN_MIGRATIONS: 'true',
        }),
      ).toBe(true);
    });

    it('skips local dev by default and supports force or RUN_MIGRATIONS=true', () => {
      expect(shouldRunMigrations({})).toBe(false);
      expect(shouldRunMigrations({ NODE_ENV: 'development' })).toBe(false);
      expect(shouldRunMigrations({ NODE_ENV: 'test' })).toBe(false);
      expect(shouldRunMigrations({ NODE_ENV: 'development' }, true)).toBe(true);
      expect(
        shouldRunMigrations({
          NODE_ENV: 'development',
          RUN_MIGRATIONS: 'true',
        }),
      ).toBe(true);
    });
  });

  describe('listMigrationFiles', () => {
    it('orders dependency migrations in ORDERED_MIGRATIONS order', () => {
      const dir = path.resolve(process.cwd(), 'migrations');
      const files = listMigrationFiles(dir);
      expect(files).toEqual(ORDERED_MIGRATIONS);
    });

    it('places extra sql files alphabetically after ORDERED_MIGRATIONS and ignores non-sql files', () => {
      const dir = makeTempMigrationsDir({
        'README.md': 'ignore me',
        'z_extra.sql': 'SELECT 3;',
        'reviewed_bills.sql': 'SELECT 2;',
        'a_extra.sql': 'SELECT 4;',
        'receipt_uploads.sql': 'SELECT 1;',
      });
      expect(listMigrationFiles(dir)).toEqual([
        'receipt_uploads.sql',
        'reviewed_bills.sql',
        'a_extra.sql',
        'z_extra.sql',
      ]);
    });
  });

  describe('runMigrations execution, locking, idempotency, and checksums', () => {
    it('skips without connecting when environment disables migrations', async () => {
      const dir = makeTempMigrationsDir({ '01_init.sql': 'CREATE TABLE x();' });
      const mock = createMockClient();

      const result = await runMigrations({
        migrationsDir: dir,
        env: { NODE_ENV: 'production', VERCEL_ENV: 'preview' },
        client: mock.client,
      });

      expect(result).toEqual({ applied: [], skipped: [] });
      expect(mock.wasConnected()).toBe(false);
      expect(mock.executedSql).toEqual([]);
    });

    it('runs idempotently across double invocations and manages advisory lock', async () => {
      const dir = makeTempMigrationsDir({
        '01_first.sql': 'CREATE TABLE first_t (id int);',
        '02_second.sql': 'CREATE TABLE second_t (id int);',
      });
      const sharedMigrations = new Map<string, string>();

      const firstMock = createMockClient({ migrations: sharedMigrations });
      const firstRun = await runMigrations({
        migrationsDir: dir,
        env: { VERCEL_ENV: 'production' },
        client: firstMock.client,
      });

      expect(firstRun).toEqual({
        applied: ['01_first.sql', '02_second.sql'],
        skipped: [],
      });
      expect(firstMock.executedSql).toEqual([
        'CREATE TABLE first_t (id int);',
        'CREATE TABLE second_t (id int);',
      ]);
      expect(firstMock.locks).toEqual([ADVISORY_LOCK_KEY]);
      expect(firstMock.unlocks).toEqual([ADVISORY_LOCK_KEY]);
      expect(firstMock.wasEnded()).toBe(true);

      const secondMock = createMockClient({ migrations: sharedMigrations });
      const secondRun = await runMigrations({
        migrationsDir: dir,
        env: { VERCEL_ENV: 'production' },
        client: secondMock.client,
      });

      expect(secondRun).toEqual({
        applied: [],
        skipped: ['01_first.sql', '02_second.sql'],
      });
      expect(secondMock.executedSql).toEqual([]);
      expect(secondMock.locks).toEqual([ADVISORY_LOCK_KEY]);
      expect(secondMock.unlocks).toEqual([ADVISORY_LOCK_KEY]);
      expect(secondMock.wasEnded()).toBe(true);
    });

    it('fails fast on checksum drift without executing later migrations and releases lock', async () => {
      const dir = makeTempMigrationsDir({
        '01_first.sql': 'CREATE TABLE first_t (id int);\n',
        '02_second.sql': 'CREATE TABLE second_t (id int);\n',
      });
      const sharedMigrations = new Map<string, string>();

      const initialMock = createMockClient({ migrations: sharedMigrations });
      await runMigrations({
        migrationsDir: dir,
        force: true,
        client: initialMock.client,
      });

      fs.writeFileSync(
        path.join(dir, '01_first.sql'),
        'CREATE TABLE first_t (id bigint);\n',
        'utf8',
      );

      const driftMock = createMockClient({ migrations: sharedMigrations });
      await expect(
        runMigrations({
          migrationsDir: dir,
          force: true,
          client: driftMock.client,
        }),
      ).rejects.toThrow(
        /Checksum mismatch for applied migration "01_first\.sql"/,
      );

      expect(driftMock.executedSql).toEqual([]);
      expect(driftMock.locks).toEqual([ADVISORY_LOCK_KEY]);
      expect(driftMock.unlocks).toEqual([ADVISORY_LOCK_KEY]);
      expect(driftMock.wasEnded()).toBe(true);
    });

    it('normalizes CRLF and LF to the same SHA-256 checksum', () => {
      expect(computeMigrationChecksum('SELECT 1;\r\nSELECT 2;\r\n')).toBe(
        computeMigrationChecksum('SELECT 1;\nSELECT 2;\n'),
      );
    });

    it('self-heals legacy Windows CRLF checksums in schema_migrations without re-running SQL', async () => {
      const sql =
        'CREATE TABLE first_t (id int);\nCREATE INDEX idx_t ON first_t(id);\n';
      const dir = makeTempMigrationsDir({
        '01_first.sql': sql,
        '02_new.sql': 'CREATE TABLE second_t (id int);\n',
      });
      const sharedMigrations = new Map<string, string>([
        ['01_first.sql', computeLegacyCrlfChecksum(sql)],
      ]);

      const mock = createMockClient({ migrations: sharedMigrations });
      const result = await runMigrations({
        migrationsDir: dir,
        env: { VERCEL_ENV: 'production' },
        client: mock.client,
      });

      expect(result).toEqual({
        applied: ['02_new.sql'],
        skipped: ['01_first.sql'],
      });
      expect(mock.executedSql).toEqual(['CREATE TABLE second_t (id int);\n']);
      expect(sharedMigrations.get('01_first.sql')).toBe(
        computeMigrationChecksum(sql),
      );
    });

    it('records legacy tables without re-executing SQL and resumes safely after failure', async () => {
      const dir = makeTempMigrationsDir({
        'receipt_uploads.sql': 'CREATE TABLE receipt_uploads ();',
        '02_fail_once.sql': 'CREATE TABLE step_two ();',
      });
      const sharedMigrations = new Map<string, string>();

      const failingMock = createMockClient({
        migrations: sharedMigrations,
        legacyApplied: new Set(['receipt_uploads.sql']),
        failOnSql: /step_two/,
      });

      await expect(
        runMigrations({
          migrationsDir: dir,
          env: { NODE_ENV: 'staging', RUN_MIGRATIONS: 'true' },
          client: failingMock.client,
        }),
      ).rejects.toThrow('Transient SQL execution error');

      expect(failingMock.executedSql).toEqual([]);
      expect(sharedMigrations.has('receipt_uploads.sql')).toBe(true);
      expect(sharedMigrations.has('02_fail_once.sql')).toBe(false);
      expect(failingMock.unlocks).toEqual([ADVISORY_LOCK_KEY]);
      expect(failingMock.wasEnded()).toBe(true);

      const retryMock = createMockClient({ migrations: sharedMigrations });
      const retryRun = await runMigrations({
        migrationsDir: dir,
        env: { NODE_ENV: 'staging', RUN_MIGRATIONS: 'true' },
        client: retryMock.client,
      });

      expect(retryRun).toEqual({
        applied: ['02_fail_once.sql'],
        skipped: ['receipt_uploads.sql'],
      });
      expect(retryMock.executedSql).toEqual(['CREATE TABLE step_two ();']);
    });
  });
});
