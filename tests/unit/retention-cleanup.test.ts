/**
 * F5-5 slice 5 — bounded artifact cleanup + intent reconciliation (unit).
 *
 * Covers the queue's slice-5 requirements at the storage layer: the
 * bounded cleanup path over the deletion's durable intents (completion +
 * the `retention.deletion_completed` event), shared-content reference
 * preservation (retained proposals/reviews/invocations keep the bytes),
 * unsafe paths under project policy (non-digest values fail the intent
 * and touch nothing outside the store), partial failure + retry after
 * interruption, restart behavior (intents are durable rows), replay
 * (idempotent no-op), bounded failure surfacing, project isolation,
 * F6-owned protection (nothing outside proposal-content is touched) and
 * the read-only intent listing. All fixtures are disposable (temp dirs +
 * file-backed DBs).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { previewProjectRetention } from '../../src/server/retention/preview.js';
import { deleteProjectRetentionHistory } from '../../src/server/retention/deletion.js';
import {
  RETENTION_CLEANUP_MAX_ATTEMPTS,
  listRetentionCleanupIntents,
  reconcileRetentionCleanup,
} from '../../src/server/retention/cleanup.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

let root: string;
let app: AppDatabase;
let contentDir: string;
let seq = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acc-cleanup-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'ws'), { recursive: true });
  app = openDatabase({ path: join(root, 'data', 'app.db') });
  runMigrations(app, allMigrations);
  contentDir = join(root, 'data', 'proposal-content');
  mkdirSync(contentDir, { recursive: true });
  seq = 0;
});

afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});

// --- disposable fixtures -------------------------------------------------

function newProject(): number {
  seq += 1;
  const dir = join(root, `ws-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `cleanup-${seq}` }, { actor: 'test', now: NOW })
    .id;
}

function writeContent(digest: string): string {
  const path = join(contentDir, digest);
  writeFileSync(path, `bytes-${digest.slice(0, 8)}`);
  return path;
}

/** A terminal run whose proposal carries the given content digests. */
function seedRunWithProposal(
  projectId: number,
  proposalDigest: string,
  baseDigest: string,
): number {
  seq += 1;
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
      )
      .run(projectId, `card-${seq}`, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  const runId = Number(
    app
      .statement(
        'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(cardId, projectId, `goal-${seq}`, 'accepted', NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  seq += 1;
  const planRevisionId = Number(
    app
      .statement(
        'INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?)',
      )
      .run(runId, `goal-${seq}`, '[]', '{}', '[]', '[]', NOW_ISO).lastInsertRowid,
  );
  seq += 1;
  const proposalId = `prop-${seq}`;
  app
    .statement(
      'INSERT INTO proposals (id, run_id, project_id, plan_revision_id, base_digest, proposal_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      proposalId,
      runId,
      projectId,
      planRevisionId,
      baseDigest,
      proposalDigest,
      NOW_ISO,
      NOW_ISO,
    );
  return runId;
}

function previewAndDelete(projectId: number): string {
  const token = previewProjectRetention(app, projectId, NOW).token;
  deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
  return token;
}

function intentRow(projectId: number): Record<string, unknown> {
  return app
    .statement('SELECT * FROM retention_cleanup_intents WHERE project_id = ?')
    .get(projectId) as Record<string, unknown>;
}

// --- the bounded cleanup path --------------------------------------------

describe('retention cleanup — completion', () => {
  it("unlinks the deleted proposals' content objects, completes the intent and records the completed event", () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    const pathB = writeContent(DIGEST_B);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_B);
    previewAndDelete(projectId);
    expect(intentRow(projectId)['status']).toBe('pending');

    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.processed).toBe(1);
    expect(summary.completed).toBe(1);
    expect(summary.digestsRemoved.sort()).toEqual([DIGEST_A, DIGEST_B].sort());
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
    expect(intentRow(projectId)['status']).toBe('completed');
    const completed = app
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_completed'")
      .get() as { c: number };
    expect(Number(completed.c)).toBe(1);
  });

  it('preserves content objects referenced by retained records (shared-content references)', () => {
    const projectId = newProject();
    const retainedProject = newProject();
    const pathShared = writeContent(DIGEST_A);
    const pathGone = writeContent(DIGEST_B);
    // The deleted run's proposal carries DIGEST_A (shared) + DIGEST_B.
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_B);
    // A retained proposal in ANOTHER project references the shared digest.
    seedRunWithProposal(retainedProject, DIGEST_A, DIGEST_C);
    previewAndDelete(projectId);

    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.digestsPreserved).toEqual([DIGEST_A]);
    expect(summary.digestsRemoved).toEqual([DIGEST_B]);
    expect(existsSync(pathShared)).toBe(true); // the shared bytes survive
    expect(existsSync(pathGone)).toBe(false);
    expect(intentRow(projectId)['status']).toBe('completed');
  });

  it('is a no-op replay (completed intents are not re-consumed)', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.processed).toBe(0);
    expect(second.completed).toBe(0);
    expect(existsSync(pathA)).toBe(false);
  });
});

describe('retention cleanup — unsafe paths and bounded failure', () => {
  it('fails the intent on an unsafe digest and touches nothing outside the store', () => {
    const projectId = newProject();
    const evilPath = join(root, 'evil.txt');
    writeFileSync(evilPath, 'must survive');
    // A proposal whose "digest" is a path traversal — the deletion records
    // it; the cleanup must reject it under project policy.
    seedRunWithProposal(projectId, '../evil', DIGEST_A);
    const pathA = writeContent(DIGEST_A);
    previewAndDelete(projectId);

    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.failed).toBe(1);
    const row = intentRow(projectId);
    expect(row['status']).toBe('failed');
    expect(String(row['last_error'])).toContain('unsafe digest');
    expect(existsSync(evilPath)).toBe(true); // nothing outside the store touched
    expect(existsSync(pathA)).toBe(true); // the pass stopped at the unsafe digest
  });

  it('retries after an interruption and surfaces incomplete cleanup meanwhile', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    // Block the unlink: a DIRECTORY at the object path (unlink fails).
    rmSync(pathA);
    mkdirSync(pathA);

    const first = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(first.completed).toBe(0);
    expect(first.pending).toBe(1);
    const mid = intentRow(projectId);
    expect(mid['status']).toBe('pending');
    expect(mid['attempts']).toBe(1);
    expect(String(mid['last_error'])).toContain('artifact cleanup failed');

    // The interruption clears; the retry completes (idempotent).
    rmSync(pathA, { recursive: true, force: true });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.completed).toBe(1);
    expect(intentRow(projectId)['status']).toBe('completed');
  });

  it('surfaces a permanently failing intent as failed after the bounded attempts', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    rmSync(pathA);
    mkdirSync(pathA); // keeps failing
    for (let i = 0; i < RETENTION_CLEANUP_MAX_ATTEMPTS; i += 1) {
      reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    }
    const row = intentRow(projectId);
    expect(row['status']).toBe('failed');
    expect(row['attempts']).toBe(RETENTION_CLEANUP_MAX_ATTEMPTS);
    expect(String(row['last_error']).length).toBeGreaterThan(0);
    // A further pass does not re-consume a failed intent.
    const extra = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(extra.processed).toBe(0);
  });
});

describe('retention cleanup — edge fixtures', () => {
  it('completes an intent on the real clock (no now injected)', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    const summary = reconcileRetentionCleanup(app, { actor: 'test' });
    expect(summary.completed).toBe(1);
    expect(existsSync(pathA)).toBe(false);
  });

  it('completes a legacy intent with malformed scope evidence (no digests to clean)', () => {
    const projectId = newProject();
    app
      .statement(
        `INSERT INTO retention_cleanup_intents (project_id, token, scope_json, deleted_json, status, created_at, updated_at) VALUES (?, ?, 'not-json', '{}', 'pending', ?, ?)`,
      )
      .run(projectId, 'legacy-token', NOW_ISO, NOW_ISO);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(intentRow(projectId)['status']).toBe('completed');
  });

  it('stops at the first failure (a later digest is untouched until the retry)', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    const pathB = writeContent(DIGEST_B);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_B);
    previewAndDelete(projectId);
    rmSync(pathA);
    mkdirSync(pathA); // A's unlink fails
    const first = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(first.completed).toBe(0);
    expect(existsSync(pathB)).toBe(true); // B untouched — the pass stopped at A
    rmSync(pathA, { recursive: true, force: true });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.completed).toBe(1);
    expect(existsSync(pathB)).toBe(false);
  });
});

describe('retention cleanup — restart, isolation and protection', () => {
  it('survives a restart (the intent is a durable row; cleanup completes after reopening)', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    // "Restart": close the database and reopen the same file.
    const dbPath = app.path;
    app.close();
    app = openDatabase({ path: dbPath });
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(existsSync(pathA)).toBe(false);
    expect(
      (
        app
          .statement('SELECT status FROM retention_cleanup_intents WHERE project_id = ?')
          .get(projectId) as { status: string }
      ).status,
    ).toBe('completed');
  });

  it('never touches files outside the proposal-content store (F6-owned protection)', () => {
    const projectId = newProject();
    const pathA = writeContent(DIGEST_A);
    // A snapshot-style artifact elsewhere in the private dir + a workspace
    // file: F6-owned/recovery categories stay protected until their
    // contract is available.
    const snapshotArtifact = join(root, 'data', 'snapshot-fake.bin');
    writeFileSync(snapshotArtifact, 'f6-owned');
    const wsFile = join(root, 'ws-1', 'user-file.txt');
    writeFileSync(wsFile, 'user data');
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(snapshotArtifact)).toBe(true);
    expect(existsSync(wsFile)).toBe(true);
  });

  it('lists intents (newest first) with the project filter', () => {
    const projectId = newProject();
    const other = newProject();
    writeContent(DIGEST_A);
    seedRunWithProposal(projectId, DIGEST_A, DIGEST_A);
    previewAndDelete(projectId);
    const all = listRetentionCleanupIntents(app);
    expect(all.length).toBe(1);
    expect(all[0]).toMatchObject({ projectId, status: 'pending', attempts: 0 });
    expect(all[0]!.token.length).toBeGreaterThan(0);
    const scoped = listRetentionCleanupIntents(app, projectId);
    expect(scoped.length).toBe(1);
    expect(listRetentionCleanupIntents(app, other).length).toBe(0);
  });
});
