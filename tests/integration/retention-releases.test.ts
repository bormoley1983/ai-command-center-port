/**
 * P03 attempt-4 retention regression: execution_releases and
 * worker_step_reservations FK-reference runs (restrictive). A terminal
 * released run must be previewed and deleted with its children in
 * dependency order (reservations before releases), while a run with a
 * still-reserved worker step stays protected.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { previewProjectRetention } from '../../src/server/retention/preview.js';
import { deleteProjectRetentionHistory } from '../../src/server/retention/deletion.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);

let app: AppDatabase;
let sandboxRoot: string;
let seq = 0;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-retention-releases-'));
  seq = 0;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function newProject(): number {
  seq += 1;
  const dir = join(sandboxRoot, `proj-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `rel-${seq}` }, { actor: 'test', now: NOW }).id;
}

function newRun(projectId: number, state: string): number {
  seq += 1;
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
      )
      .run(projectId, `card-${seq}`, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  return Number(
    app
      .statement(
        'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(cardId, projectId, `goal-${seq}`, state, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
}

function addReleasedRun(runId: number, reservationState: string): void {
  const releaseId = Number(
    app
      .statement(
        "INSERT INTO execution_releases (run_id, plan_revision, mode, mode_revision, state, generation, created_at, released_at) VALUES (?, 1, 'manual', 1, 'released', 1, ?, ?)",
      )
      .run(runId, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  app
    .statement(
      'INSERT INTO worker_step_reservations (run_id, release_id, plan_revision, state, created_at) VALUES (?, ?, 1, ?, ?)',
    )
    .run(runId, releaseId, reservationState, NOW_ISO);
}

function count(sql: string, ...params: number[]): number {
  return Number((app.statement(sql).get(...params) as { n: number }).n);
}

describe('retention with P03 release children', () => {
  it('deletes a terminal released run with its children and protects a reserved run', () => {
    const projectId = newProject();
    const terminalRun = newRun(projectId, 'accepted');
    addReleasedRun(terminalRun, 'settled');
    const activeRun = newRun(projectId, 'accepted');
    addReleasedRun(activeRun, 'reserved');

    const preview = previewProjectRetention(app, projectId, NOW);
    expect(preview.eligibleRuns).toContain(terminalRun);
    expect(preview.protectedRuns).toContain(activeRun);
    expect(preview.protectedRuns).not.toContain(terminalRun);
    expect(preview.affected['worker_step_reservations']).toBe(1);
    expect(preview.affected['execution_releases']).toBe(1);

    const result = deleteProjectRetentionHistory(app, projectId, preview.token, {
      actor: 'test',
      now: NOW,
    });
    expect(result.deleted['worker_step_reservations']).toBe(1);
    expect(result.deleted['execution_releases']).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM runs WHERE id = ?', terminalRun)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM runs WHERE id = ?', activeRun)).toBe(1);
    expect(
      count('SELECT COUNT(*) AS n FROM worker_step_reservations WHERE run_id = ?', activeRun),
    ).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM execution_releases WHERE run_id = ?', activeRun)).toBe(
      1,
    );
    expect(app.statement('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
