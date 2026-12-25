/**
 * F1 auth migration (version 2) validation.
 *
 * Covers the schema contract of `migrations-auth.ts`:
 * - fresh install: all tables/indexes/columns land with the registry
 * - upgrade path: a version-1 database (F0 baseline only) upgrades cleanly,
 *   preserving existing data and bumping the app_meta marker
 * - foreign keys are enforced (sessions/credentials must reference an account)
 * - usernames are unique
 * - the generation default and the "session timestamps are service-written"
 *   contract (no database defaults on sessions timestamps) hold
 *
 * The single-account product rule ("first setup succeeds, second setup is
 * rejected") is intentionally NOT a database constraint — it is enforced by
 * the setup command inside its write transaction and tested there
 * (tests/integration/host-account-commands.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations, appliedMigrations } from '../../src/server/db/migrations.js';
import { baselineMigration, allMigrations } from '../../src/server/db/migrations-baseline.js';
import { authMigration } from '../../src/server/db/migrations-auth.js';

let app: AppDatabase;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
});

afterEach(() => {
  app.close();
});

function tableColumns(table: string): string[] {
  return app
    .statement<{ name: string }>(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);
}

function insertAccount(username: string): number {
  const result = app.statement('INSERT INTO accounts (username) VALUES (?)').run(username);
  return Number(result.lastInsertRowid);
}

function insertCredentials(
  accountId: number,
  overrides: Partial<{ salt: string; hash: string }> = {},
): void {
  app
    .statement(
      `INSERT INTO credentials (account_id, scrypt_n, scrypt_r, scrypt_p, salt, hash)
       VALUES (?, 32768, 8, 1, ?, ?)`,
    )
    .run(accountId, overrides.salt ?? 'aabbccdd', overrides.hash ?? 'deadbeef');
}

function insertSession(accountId: number, generation: number, nowIso: string): void {
  app
    .statement(
      `INSERT INTO sessions (token_hash, account_id, generation, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(`hash-${accountId}-${generation}`, accountId, generation, nowIso, nowIso, nowIso);
}

describe('auth migration (version 2)', () => {
  it('creates the accounts/credentials/sessions schema on a fresh install', () => {
    const result = runMigrations(app, allMigrations);
    expect(result.applied.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
      27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    ]);

    expect(tableColumns('accounts')).toEqual(['id', 'username', 'created_at']);
    expect(tableColumns('credentials')).toEqual([
      'account_id',
      'scrypt_n',
      'scrypt_r',
      'scrypt_p',
      'salt',
      'hash',
      'generation',
      'updated_at',
    ]);
    expect(tableColumns('sessions')).toEqual([
      'token_hash',
      'account_id',
      'generation',
      'created_at',
      'last_seen_at',
      'expires_at',
    ]);

    // Per-account invalidation index exists.
    const indexes = app
      .statement<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions'",
      )
      .all()
      .map((row) => row.name);
    expect(indexes).toContain('idx_sessions_account');

    // The app_meta marker stays truthful (bumped by the latest applied
    // migration — the F5-3 retry-schedule migration lands version 19, the
    // F5-3 round-1 P1 retry-schedule local-only binding lands version 20,
    // the F5-3 slice-3 review F4 retry-schedule window-start migration
    // lands version 21, the F5-3 slice-3 review round-2 G1/G2
    // review-dispatch-recovery migration lands version 22, the F5-3
    // slice-3 review round-3 H1/H2 bridge-intent migration lands version
    // 23, and the F5 remediation slice-3 provider retry-timing migration
    // lands version 33), and the F6-1 durable apply-intent migration
    // (ADR 0013) lands version 34), and the F6-2 guarded-apply journal
    // migration (ADR 0014) lands version 35).
    const meta = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
      .get()!;
    expect(meta.value).toBe('58');
  });

  it('upgrades a version-1 database cleanly, preserving existing data', () => {
    // Simulate an F0-era database: baseline applied, nothing else.
    runMigrations(app, [baselineMigration]);
    app
      .statement("INSERT INTO app_meta (key, value) VALUES ('interchange_marker', 'keep-me')")
      .run();
    const before = appliedMigrations(app);
    expect(before).toHaveLength(1);

    const result = runMigrations(app, allMigrations);
    // F1 (auth), F2 (board-projects, board-state), F3
    // (provider-settings, runs), F4 (workspace), F4.5 (proposals),
    // F4 review #9 (reservation-owner), F4 review #2 (grant-claims)
    // F4 review #2 (grant-binding), F4.7a (command-approvals), the
    // F4 review-remediation command-approval-revision migration, the
    // F4 Codex-remediation command-approval-granted-decision migration,
    // the F5-1 reviewer-invocations migration, the F5-1 review-round-2
    // reviewer-cancellation migration, the F5-1 review-round-3
    // reviewer-uncertain migration, the F5-2 cycle-controls migration, the
    // the F5-3 retry-schedule migration, the F5-3 round-1 P1 retry-schedule
    // local-only binding migration, the F5-3 slice-3 review F4 retry-
    // schedule window-start migration, the F5-3 slice-3 review round-2
    // G1/G2 review-dispatch-recovery migration, the F5-3 slice-3
    // review round-3 H1/H2 review-dispatch-bridge-intent migration and
    // the F5 remediation slice-3 provider-retry-config migration (v33)
    // the F6-1 durable apply-intent migration (v34, ADR 0013), the
    // F6-2 guarded-apply journal migration (v35, ADR 0014) and the F6-2
    // identity-safety journal extension (v36, review e432841b) are all
    // pending on a version-1 database and apply in version order.
    expect(result.applied).toHaveLength(48);
    expect(result.applied[0]!.version).toBe(2);
    expect(result.applied[1]!.version).toBe(3);
    expect(result.applied[2]!.version).toBe(4);
    expect(result.applied[3]!.version).toBe(5);
    expect(result.applied[4]!.version).toBe(6);
    expect(result.applied[5]!.version).toBe(7);
    expect(result.applied[6]!.version).toBe(8);
    expect(result.applied[7]!.version).toBe(9);
    expect(result.applied[8]!.version).toBe(10);
    expect(result.applied[9]!.version).toBe(11);
    expect(result.applied[10]!.version).toBe(12);
    expect(result.applied[11]!.version).toBe(13);
    expect(result.applied[12]!.version).toBe(14);
    expect(result.applied[13]!.version).toBe(15);
    expect(result.applied[14]!.version).toBe(16);
    expect(result.applied[15]!.version).toBe(17);
    expect(result.applied[16]!.version).toBe(18);
    expect(result.applied[17]!.version).toBe(19);
    expect(result.applied[18]!.version).toBe(20);
    expect(result.applied[19]!.version).toBe(21);
    expect(result.applied[20]!.version).toBe(22);
    expect(result.applied[21]!.version).toBe(23);
    expect(result.applied[22]!.version).toBe(24);
    expect(result.applied[23]!.version).toBe(25);
    expect(result.applied[24]!.version).toBe(26);
    expect(result.applied[25]!.version).toBe(27);
    expect(result.applied[26]!.version).toBe(28);
    expect(result.applied[27]!.version).toBe(29);
    expect(result.applied[28]!.version).toBe(30);
    expect(result.applied[29]!.version).toBe(31);
    expect(result.applied[30]!.version).toBe(32);
    expect(result.applied[31]!.version).toBe(33);
    expect(result.applied[32]!.version).toBe(34);
    expect(result.applied[33]!.version).toBe(35);
    expect(result.skipped).toBe(1);

    // Existing data survived; the marker was bumped, not reset.
    const marker = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'interchange_marker'")
      .get()!;
    expect(marker.value).toBe('keep-me');
    const meta = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
      .get()!;
    expect(meta.value).toBe('58');

    // The new tables are usable on the upgraded database.
    const accountId = insertAccount('owner');
    insertCredentials(accountId);
    insertSession(accountId, 1, '2026-12-06T00:00:00.000Z');
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM sessions').get()!.c).toBe(1);
  });

  it('enforces foreign keys from credentials and sessions to accounts', () => {
    runMigrations(app, allMigrations);

    expect(() => insertCredentials(999)).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => insertSession(999, 1, '2026-12-06T00:00:00.000Z')).toThrow(
      /FOREIGN KEY constraint failed/,
    );

    // A real account satisfies both.
    const accountId = insertAccount('owner');
    insertCredentials(accountId);
    insertSession(accountId, 1, '2026-12-06T00:00:00.000Z');
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM credentials').get()!.c).toBe(1);
  });

  it('rejects duplicate usernames', () => {
    runMigrations(app, allMigrations);
    insertAccount('owner');
    expect(() => insertAccount('owner')).toThrow(/UNIQUE constraint failed/);
  });

  it('defaults the credential generation to 1 and stamps updated_at', () => {
    runMigrations(app, allMigrations);
    const accountId = insertAccount('owner');
    insertCredentials(accountId);

    const row = app
      .statement<{ generation: number; updated_at: string }>(
        'SELECT generation, updated_at FROM credentials',
      )
      .get()!;
    expect(row.generation).toBe(1);
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('requires service-written timestamps on sessions (no database defaults)', () => {
    runMigrations(app, allMigrations);
    const accountId = insertAccount('owner');

    // Omitting created_at must fail: the session service owns these values
    // (its injectable clock drives expiry), a DB-side default would bypass it.
    expect(() =>
      app
        .statement(
          `INSERT INTO sessions (token_hash, account_id, generation, last_seen_at, expires_at)
           VALUES ('h1', ?, 1, '2026-12-06T00:00:00.000Z', '2026-12-07T00:00:00.000Z')`,
        )
        .run(accountId),
    ).toThrow(/NOT NULL constraint failed: sessions.created_at/);
  });

  it('the auth migration is registered exactly once with version 2', () => {
    const versions = allMigrations.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect(allMigrations).toContain(authMigration);
    expect(authMigration.version).toBe(2);
    expect(authMigration.name).toBe('auth');
  });
});
