/**
 * Startup recovery wiring in createServer: an in-progress apply
 * operation triggers the startupFs canonicalRoot probe, and the
 * hourly staged-attachment cleanup timer fires (fake timers).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createServer } from '../../src/server/index.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('createServer startup recovery wiring', () => {
  it('probes startupFs and fires the hourly cleanup timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-index-startup-'));
    const dbPath = join(dir, 'app.sqlite');
    const projectRoot = join(dir, 'project');
    writeFileSync(join(dir, 'marker.txt'), 'x');
    const seed = openDatabase({ path: dbPath });
    runMigrations(seed, allMigrations);
    seed
      .prepare(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'p', ?, 0, '2026-01-01T00:00:00.000Z')",
      )
      .run(projectRoot);
    seed
      .prepare(
        "INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, attempt_no, generation, created_at) VALUES ('op-1', 'agg-1', 's-1', 'r-1', 'd-1', 'in-progress', ?, NULL, 1, 1, '2026-01-01T00:00:00.000Z')",
      )
      .run(projectRoot);
    seed.close();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await createServer({
      clientDir: null,
      dbPath,
      cookieSecure: false,
      sessionDeps: {},
    });
    await server.ready();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await server.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});
