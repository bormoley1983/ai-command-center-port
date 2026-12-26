import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createServer } from '../../src/server/index.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function freshDb() {
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  return db;
}
function makeProject(db: any, root: string) {
  db.statement(
    `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('p', ?, 0, '2026-01-01', 1)`,
  ).run(root);
  return Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
}

describe('createServer startup recovery (shared db)', () => {
  it('recovers in-progress apply via startupFs and reconciles stale reservations/operations', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'srv-cov-')));
    writeFileSync(join(root, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const db = freshDb();
    makeProject(db, root);
    // Minimal aggregate row so the journal row FK/state checks resolve.
    db.statement(
      `INSERT INTO integration_aggregates (id, session_id, checkpoint_revision, candidate_ids_json, resolution_ids_json, preimages_json, postimages_json, base_digest, digest, status, revision, created_at, updated_at) VALUES ('agg-1', 's', 'ck', '[]', '[]', '{}', '{}', 'd', 'd', 'frozen', '1', '2026-01-01', '2026-01-01')`,
    ).run();
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('op-1', 'agg-1', 's', '1', 'd', 'in-progress', ?, '2026-01-01')`,
    ).run(root);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES ('agg-1', 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01')`,
    ).run(JSON.stringify('alpha\nbeta\ngamma\n'), JSON.stringify('ALPHA\nbeta\ngamma\n'));
    const server = await createServer({
      db,
      recoverSharedDb: true,
      clientDir: null,
      logger: false,
    });
    await server.ready();
    const op = db
      .statement("SELECT state FROM integration_apply_operations WHERE key = 'op-1'")
      .get() as any;
    expect(['rolled-back', 'uncertain', 'reclaiming']).toContain(op.state);
    await server.close();
    db.close();
  });

  it('startup operation reconciliation catch logs and server still starts', async () => {
    const db = freshDb();
    db.exec('DROP TABLE operations');
    const server = await createServer({ db, clientDir: null, logger: false });
    await server.ready();
    expect(server.server.listening).toBe(false);
    await server.close();
    db.close();
  });
});

describe('ownership lease renewal timer (owned db)', () => {
  it('closes server when renewal returns false (lease released externally)', async () => {
    vi.useFakeTimers();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lease-')));
    const dbPath = join(dir, 'app.db');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await createServer({ dbPath, clientDir: null, logger: false });
    await server.ready();
    const other: any = openDatabase({ path: dbPath });
    other
      .statement(
        "UPDATE integration_ownership_leases SET released_at = '2026-01-02' WHERE released_at IS NULL",
      )
      .run();
    other.close();
    vi.advanceTimersByTime(20_001);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('ownership lease lost'));
    await server.close();
  });

  it('closes server when renewal throws (lease table dropped externally)', async () => {
    vi.useFakeTimers();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lease-')));
    const dbPath = join(dir, 'app.db');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await createServer({ dbPath, clientDir: null, logger: false });
    await server.ready();
    const other: any = openDatabase({ path: dbPath });
    other.exec('DROP TABLE integration_ownership_leases');
    other.close();
    vi.advanceTimersByTime(20_001);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('ownership lease renewal failed'));
    // The timer already initiated server.close(); restore the table so its
    // onClose release succeeds, then await the (idempotent) close.
    const other2: any = openDatabase({ path: dbPath });
    other2.exec(
      'CREATE TABLE integration_ownership_leases (id INTEGER PRIMARY KEY, owner_id TEXT, db_path TEXT, pid INTEGER, heartbeat_at TEXT, released_at TEXT)',
    );
    other2.close();
    await server.close();
  });
});
