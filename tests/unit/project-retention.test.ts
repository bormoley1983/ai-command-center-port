/**
 * F5-5 slice 2 — project retention settings store + migration (unit).
 *
 * Covers the queue's slice-2 requirements at the storage layer:
 * defaults (new AND pre-existing projects keep histories indefinitely —
 * the v28 ALTER's DEFAULT covers existing rows with no backfill),
 * validation (the implemented mode domain, typed 400/404 errors) and
 * revision-based change tracking. The API surface (auth/CSRF/
 * isolation/persistence) is covered by
 * tests/integration/project-retention-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { projectRetentionMigration } from '../../src/server/db/migrations-project-retention.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import {
  RETENTION_MODES,
  getProjectRetention,
  updateProjectRetention,
} from '../../src/server/retention/settings.js';

const NOW = (): Date => new Date('2026-12-15T00:00:00.000Z');

let app: AppDatabase;
let sandboxRoot: string;
let projectSeq = 0;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-retention-'));
  projectSeq = 0;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function register(): number {
  projectSeq += 1;
  const dir = join(sandboxRoot, `proj-${projectSeq}`);
  mkdirSync(dir, { recursive: true });
  const project = registerProject(
    app,
    { path: dir, alias: `retained-${projectSeq}` },
    { actor: 'test-owner', now: NOW },
  );
  return project.id;
}

describe('retention settings — defaults (queue slice 2)', () => {
  it('a newly created project defaults to indefinite retention', () => {
    const projectId = register();
    expect(getProjectRetention(app, projectId)).toEqual({
      projectId,
      retentionMode: 'retain',
      revision: 1,
    });
  });

  it('the migration covers EXISTING projects: a pre-v28 row defaults to retain with no backfill', () => {
    const legacy = openDatabase({ path: ':memory:' });
    try {
      // Migrate only up to v27 — the state before the retention setting.
      runMigrations(
        legacy,
        allMigrations.filter((migration) => migration.version <= 27),
      );
      legacy
        .statement(
          "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('legacy', ?, 0, '2026-12-01T00:00:00.000Z', 1)",
        )
        .run(join(sandboxRoot, 'legacy-ws'));
      const legacyId = Number(
        (legacy.statement("SELECT id FROM projects WHERE alias = 'legacy'").get() as { id: number })
          .id,
      );
      // Applying v28 must give the EXISTING row 'retain' (ALTER DEFAULT).
      runMigrations(legacy, [projectRetentionMigration]);
      expect(getProjectRetention(legacy, legacyId)).toEqual({
        projectId: legacyId,
        retentionMode: 'retain',
        revision: 1,
      });
    } finally {
      legacy.close();
    }
  });
});

describe('retention settings — validation and change tracking', () => {
  it('the implemented mode domain is exactly [retain] (ADR 0010 §7)', () => {
    expect(RETENTION_MODES).toEqual(['retain']);
  });

  it('an update validates the mode against the domain (typed 400)', () => {
    const projectId = register();
    let error: unknown;
    try {
      updateProjectRetention(app, projectId, 'destroy');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as { statusCode?: number }).statusCode).toBe(400);
    expect(String((error as Error).message)).toContain('Invalid retention mode');
    // The failed update changed nothing.
    expect(getProjectRetention(app, projectId)).toMatchObject({
      retentionMode: 'retain',
      revision: 1,
    });
  });

  it('a valid update persists the mode and bumps the project revision', () => {
    const projectId = register();
    const updated = updateProjectRetention(app, projectId, 'retain');
    expect(updated).toEqual({ projectId, retentionMode: 'retain', revision: 2 });
    expect(getProjectRetention(app, projectId)).toEqual(updated);
  });

  it('unknown projects are typed 404s on both paths', () => {
    let getError: unknown;
    try {
      getProjectRetention(app, 999_999);
    } catch (err) {
      getError = err;
    }
    expect((getError as { statusCode?: number }).statusCode).toBe(404);
    let updateError: unknown;
    try {
      updateProjectRetention(app, 999_999, 'retain');
    } catch (err) {
      updateError = err;
    }
    expect((updateError as { statusCode?: number }).statusCode).toBe(404);
  });
});
