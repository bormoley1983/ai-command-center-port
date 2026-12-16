/**
 * F5-6 slice 3 — lifecycle exclusion-failure coverage.
 *
 * The Git-local exclusion is best-effort: a THROWN exclusion failure (a
 * non-typed error, or any error at all) is recorded per project and is never
 * fatal to the projection. These tests mock the exclude module to throw
 * (a permission/read failure cannot be produced portably otherwise).
 *
 * @vitest-environment node
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';

// Capability available (mechanism) + the exclude operation THROWS.
vi.mock('../../src/server/progress-log/mutation-backend.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/server/progress-log/mutation-backend.js')>();
  return {
    ...actual,
    getMutationCapability: (): { available: boolean; reason: string } => ({
      available: true,
      reason: 'test backend',
    }),
    requireMutationBackend: (): void => {},
  };
});
vi.mock('../../src/server/progress-log/exclude.js', () => ({
  ensureGitExclude: (): never => {
    throw new Error('injected exclusion failure');
  },
}));

const { syncAllProjections } = await import('../../src/server/progress-log/lifecycle.js');

let dir: string;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'progress-log-excl-')));
  db = openDatabase({ path: join(dir, 'app.sqlite') });
  runMigrations(db, allMigrations);
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* already closed */
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('syncAllProjections — exclusion failure is recorded, never fatal', () => {
  it('publishes the projection and records the thrown exclusion as an unexpected error', async () => {
    const root = join(dir, 'proj');
    mkdirSync(root);
    db.statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
    ).run('p-excl', root, new Date().toISOString());
    const report = await syncAllProjections(db);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(0);
    const result = report.results[0];
    expect(result.published).toBe(true);
    // The thrown (non-typed) exclusion failure is recorded, not fatal.
    expect(result.exclusion?.status).toBe('error');
    expect(result.exclusion?.reason).toBe('unexpected');
    expect(result.error).toBeUndefined();
  });
});
