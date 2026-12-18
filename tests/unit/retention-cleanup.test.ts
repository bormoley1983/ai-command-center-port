/**
 * F5-5 slice 5 — bounded artifact cleanup + intent reconciliation (unit).
 *
 * Round-1 review remediation: candidates are the ACTUAL content-object
 * identities (operation path identities), references include operation
 * path identities (including OTHER projects' protected operations),
 * processing is transaction-bound with the publication grace window and
 * containment guards. Under the retention contract the deleted scope's
 * own operations are PRESERVED (command safety), so their content
 * objects are protected by their own retained references — cleanup
 * reconciles and records preservation; the removal path is exercised
 * with unreferenced digests (the real orphan case).
 *
 * Covers: completion + the completed event; shared-content preservation
 * (another project's operation keeps the bytes); the removal path for
 * unreferenced digests; unsafe digests failing the intent; containment
 * guards (junction-redirected store + external sentinel); the publication
 * grace window; retry after interruption; bounded failure surfacing;
 * competing passes (a stale processing skips — completion never twice);
 * restart (intents are durable rows); replay; isolation; F6 protection;
 * real-clock defaults; malformed legacy scope; the intent listing.
 * All fixtures are disposable (temp dirs + file-backed DBs).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import {
  readProposedContent,
  storeProposedContent,
} from '../../src/server/workspace/content-store.js';
import { recordOperationPaths } from '../../src/server/workspace/operations.js';
import { previewProjectRetention } from '../../src/server/retention/preview.js';
import { deleteProjectRetentionHistory } from '../../src/server/retention/deletion.js';
import {
  RETENTION_CLEANUP_MAX_ATTEMPTS,
  listRetentionCleanupIntents,
  processRetentionCleanupIntent,
  reconcileRetentionCleanup,
} from '../../src/server/retention/cleanup.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);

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

/** Production content publication (the real store function); the digest
 *  is the sha256 of the bytes — never pre-choosable. */
function publishContent(content: string): string {
  return storeProposedContent(app, content).digest;
}

function agePath(path: string): void {
  // Age a path out of the publication grace window deterministically.
  const past = new Date(Date.parse(NOW_ISO) - 10 * 60_000);
  utimesSync(path, past, past);
}

function fileAgePast(digest: string): void {
  agePath(join(contentDir, digest));
  // Age the publication claim too — a fresh claim grace-defers (the
  // reuse-race protection); ageing it models a publisher that finished
  // long ago (or never registers).
  const stale = new Date(Date.parse(NOW_ISO) - 10 * 60_000).toISOString();
  app
    .statement(
      'UPDATE retention_content_claims SET created_at = ?, updated_at = ? WHERE digest = ?',
    )
    .run(stale, stale, digest);
}

/** A terminal run + plan revision + proposal + the operation path
 *  identities (the ACTUAL content-object identities) for its file. */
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
  // The operation + its path identities: the content-object identities the
  // deletion records as cleanup candidates (production identity shape).
  const operationId = `op-${seq}`;
  app
    .statement(
      "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
    )
    .run(operationId, runId, projectId, NOW_ISO);
  app
    .statement(
      'INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity) VALUES (?, ?, ?, ?)',
    )
    .run(
      operationId,
      `file-${seq}.txt`,
      JSON.stringify({ kind: 'file', digest: baseDigest, size: 10, mode: 420 }),
      JSON.stringify({
        kind: 'file',
        digest: proposalDigest,
        size: 20,
        mode: 420,
        executable: false,
      }),
    );
  return runId;
}

/** A terminal run WITHOUT any operation/paths (the reference is not
 *  registered yet — the reuse-race window). */
function seedRunOnly(projectId: number): number {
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
      .run(cardId, projectId, `goal-${seq}`, 'accepted', NOW_ISO, NOW_ISO).lastInsertRowid,
  );
}

function insertIntent(projectId: number, digests: unknown[]): number {
  seq += 1;
  const scope = JSON.stringify({ deletedDigests: digests });
  return Number(
    app
      .statement(
        `INSERT INTO retention_cleanup_intents (project_id, token, scope_json, deleted_json, status, created_at, updated_at) VALUES (?, ?, ?, '{}', 'pending', ?, ?)`,
      )
      .run(projectId, `intent-${seq}`, scope, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
}

function intentIdFor(projectId: number): number {
  return Number(
    (
      app
        .statement('SELECT id FROM retention_cleanup_intents WHERE project_id = ?')
        .get(projectId) as { id: number }
    ).id,
  );
}

function previewAndDelete(projectId: number): string {
  const token = previewProjectRetention(app, projectId, NOW).token;
  deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
  return token;
}

function intentRow(intentId: number): Record<string, unknown> {
  return app
    .statement('SELECT * FROM retention_cleanup_intents WHERE id = ?')
    .get(intentId) as Record<string, unknown>;
}

// --- the bounded cleanup path --------------------------------------------

describe('retention cleanup — completion and preservation', () => {
  it("records the ACTUAL content identities and preserves objects referenced by retained operations (including another project's)", () => {
    const projectId = newProject();
    const retainedProject = newProject();
    // Production publication of the shared + private objects.
    const digestA = publishContent('shared-content');
    const digestB = publishContent('private-content-b');
    const digestC = publishContent('other-project-content');
    fileAgePast(digestA);
    fileAgePast(digestB);
    fileAgePast(digestC);
    // The deleted run's operation references A (shared) + B.
    seedRunWithProposal(projectId, digestA, digestB);
    // Another project's PROTECTED operation references the shared object.
    seedRunWithProposal(retainedProject, digestA, digestC);

    previewAndDelete(projectId);
    const recorded = JSON.parse(
      (
        app
          .statement('SELECT scope_json FROM retention_cleanup_intents WHERE project_id = ?')
          .get(projectId) as { scope_json: string }
      ).scope_json,
    ).deletedDigests as string[];
    // The candidates are the real content identities (not binding hashes).
    expect(recorded.sort()).toEqual([digestA, digestB].sort());

    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    // The deleted scope's own operations are PRESERVED (command safety),
    // so their objects are protected by their own retained references —
    // and A is shared with the other project's protected operation.
    expect(summary.digestsPreserved.sort()).toEqual([digestA, digestB].sort());
    expect(existsSync(join(contentDir, digestA))).toBe(true);
    expect(existsSync(join(contentDir, digestB))).toBe(true);
    expect(intentRow(intentIdFor(projectId))['status']).toBe('completed');
    const completed = app
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_completed'")
      .get() as { c: number };
    expect(Number(completed.c)).toBe(1);
  });

  it('removes an unreferenced content object (the real orphan case)', () => {
    const projectId = newProject();
    const digestC = publishContent('orphan-content');
    fileAgePast(digestC);
    const intentId = insertIntent(projectId, [digestC]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(summary.digestsRemoved).toEqual([digestC]);
    expect(existsSync(join(contentDir, digestC))).toBe(false);
    expect(intentRow(intentId)['status']).toBe('completed');
  });

  it('is a no-op replay (completed intents are not re-consumed)', () => {
    const projectId = newProject();
    const digestC = publishContent('replay-content');
    fileAgePast(digestC);
    insertIntent(projectId, [digestC]);
    reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.processed).toBe(0);
    expect(second.completed).toBe(0);
    expect(existsSync(join(contentDir, digestC))).toBe(false);
  });
});

describe('retention cleanup — unsafe paths and containment', () => {
  it('fails the intent on an unsafe digest and touches nothing outside the store', () => {
    const projectId = newProject();
    const evilPath = join(root, 'evil.txt');
    writeFileSync(evilPath, 'must survive');
    const digestC = publishContent('safe-content');
    fileAgePast(digestC);
    const intentId = insertIntent(projectId, ['../evil', digestC]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.failed).toBe(1);
    const row = intentRow(intentId);
    expect(row['status']).toBe('failed');
    expect(String(row['last_error'])).toContain('unsafe digest');
    expect(existsSync(evilPath)).toBe(true);
    expect(existsSync(join(contentDir, digestC))).toBe(true); // the pass stopped
  });

  it('refuses a junction-redirected store directory and leaves the external sentinel alone', () => {
    const projectId = newProject();
    // Redirect proposal-content at an external directory holding a sentinel
    // named like a content object: the guard must fail the intent, NOT
    // unlink through the redirect.
    const external = join(root, 'external');
    mkdirSync(external);
    const sentinelDigest = publishContent('sentinel-content');
    const sentinelPath = join(external, sentinelDigest);
    writeFileSync(sentinelPath, 'external sentinel — must survive');
    // Age the sentinel out of the grace window: a guard failure must fail
    // the test for the RIGHT reason (not hide behind a grace deferral).
    const past = new Date(Date.parse(NOW_ISO) - 10 * 60_000);
    utimesSync(sentinelPath, past, past);
    rmSync(contentDir, { recursive: true, force: true });
    try {
      symlinkSync(external, contentDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // The environment refused the redirect: restore the store and skip
      // honestly (the guard itself is covered by the digest-policy test).
      mkdirSync(contentDir, { recursive: true });
      return;
    }
    if (!existsSync(join(contentDir, sentinelDigest))) {
      mkdirSync(contentDir, { recursive: true });
      return;
    }
    const intentId = insertIntent(projectId, [sentinelDigest]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.failed).toBe(1);
    expect(String(intentRow(intentId)['last_error'])).toMatch(/redirect|escapes/);
    expect(existsSync(sentinelPath)).toBe(true); // nothing outside the store touched
  });
});

describe('retention cleanup — the reuse race (round-2 P1)', () => {
  it('protects a REUSED aged object until its reference is registered (two connections, pause, bytes resolve)', () => {
    const projectId = newProject();
    const runId = seedRunOnly(projectId);
    // Publisher: publish the object (claim created), then age it out of
    // the grace window — it sits aged and unreferenced.
    const digest = publishContent('reuse-content');
    fileAgePast(digest);
    // The publisher REUSES the aged object (same bytes): storeProposedContent
    // REFRESHES the protection claim before the reference is registered.
    const reused = storeProposedContent(app, 'reuse-content');
    expect(reused.digest).toBe(digest);
    // PAUSE: the reference is not registered yet. A SECOND connection
    // (the cleanup side) must not unlink the aged object under the fresh
    // claim — the mtime window alone cannot protect a reused object.
    const cleaner = openDatabase({ path: app.path });
    try {
      seq += 1;
      const intentId = Number(
        cleaner
          .statement(
            `INSERT INTO retention_cleanup_intents (project_id, token, scope_json, deleted_json, status, created_at, updated_at) VALUES (?, ?, ?, '{}', 'pending', ?, ?)`,
          )
          .run(
            projectId,
            `intent-${seq}`,
            JSON.stringify({ deletedDigests: [digest] }),
            NOW_ISO,
            NOW_ISO,
          ).lastInsertRowid,
      );
      const summary = reconcileRetentionCleanup(cleaner, { actor: 'test', now: NOW });
      expect(summary.completed).toBe(0); // deferred by the fresh claim
      expect(existsSync(join(contentDir, digest))).toBe(true); // NOT unlinked

      // The writer resumes: registration through the PRODUCTION choke
      // point releases the claim and commits the reference atomically.
      cleaner
        .statement(
          "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
        )
        .run('op-reuse', runId, projectId, NOW_ISO);
      recordOperationPaths(cleaner, 'op-reuse', [
        {
          relPath: 'reuse.txt',
          afterIdentity: {
            kind: 'file',
            digest,
            size: 14,
            mode: 420,
            executable: false,
            contentStore: true,
          },
        },
      ]);
      const claim = cleaner
        .statement('SELECT status FROM retention_content_claims WHERE digest = ?')
        .get(digest) as { status: string };
      // The claim is released (marked 'registered' — the row is the
      // permanent content-identity marker; the references protect now).
      expect(claim.status).toBe('registered');
      // The committed reference still resolves to the expected bytes.
      expect(readProposedContent({ path: join(contentDir, digest) }).toString()).toBe(
        'reuse-content',
      );

      // A later cleanup pass completes, PRESERVING the referenced object.
      const second = reconcileRetentionCleanup(cleaner, { actor: 'test', now: NOW });
      expect(second.completed).toBe(1);
      expect(second.digestsPreserved).toEqual([digest]);
      expect(existsSync(join(contentDir, digest))).toBe(true);
      expect(intentRow(intentId)['status']).toBe('completed');
    } finally {
      cleaner.close();
    }
  });
});

describe('retention cleanup — registration fence (round-3 P1)', () => {
  it('rejects registration of missing bytes after the claim expires and cleanup ran (the pause-past-grace case)', () => {
    const projectId = newProject();
    const runId = seedRunOnly(projectId);
    const digest = publishContent('pause-past-grace');
    fileAgePast(digest); // age the object + the claim out of the grace window
    // Cleanup runs (claim expired, no reference): the object is unlinked.
    insertIntent(projectId, [digest]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(summary.digestsRemoved).toEqual([digest]);
    expect(existsSync(join(contentDir, digest))).toBe(false);

    // The writer resumes: registration CANNOT commit a reference to the
    // missing bytes — fenced under the same write lock as cleanup.
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
      )
      .run('op-late', runId, projectId, NOW_ISO);
    let error: unknown;
    try {
      recordOperationPaths(app, 'op-late', [
        {
          relPath: 'late.txt',
          afterIdentity: {
            kind: 'file',
            digest,
            size: 16,
            mode: 420,
            executable: false,
            contentStore: true,
          },
        },
      ]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toContain('missing');
    // No dangling reference committed.
    const paths = app
      .statement("SELECT COUNT(*) AS c FROM operation_paths WHERE operation_id = 'op-late'")
      .get() as { c: number };
    expect(Number(paths.c)).toBe(0);
    // The safe path: republish the bytes, then registration succeeds.
    storeProposedContent(app, 'pause-past-grace');
    recordOperationPaths(app, 'op-late', [
      {
        relPath: 'late.txt',
        afterIdentity: {
          kind: 'file',
          digest,
          size: 16,
          mode: 420,
          executable: false,
          contentStore: true,
        },
      },
    ]);
    const pathsAfter = app
      .statement("SELECT COUNT(*) AS c FROM operation_paths WHERE operation_id = 'op-late'")
      .get() as { c: number };
    expect(Number(pathsAfter.c)).toBe(1);
    expect(readProposedContent({ path: join(contentDir, digest) }).toString()).toBe(
      'pause-past-grace',
    );
  });
});

describe('retention cleanup — snapshot identities are never fenced (round-4 P1)', () => {
  it('registers ordinary snapshot identities (workspace-file hashes) in a file-backed service with an EMPTY proposal-content store', () => {
    const projectId = newProject();
    const runId = seedRunOnly(projectId);
    // An ordinary project file in the workspace — hashed by a baseline
    // snapshot, NEVER published to proposal-content (the store stays
    // empty: no publishContent call).
    const wsFile = join(root, 'ws-1', 'ordinary.txt');
    writeFileSync(wsFile, 'ordinary workspace file');
    const ordinaryDigest = createHash('sha256').update('ordinary workspace file').digest('hex');
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'baseline_snapshot', ?, ?, ?)",
      )
      .run('op-snap', runId, projectId, NOW_ISO);
    // The snapshot identity shape (a workspace-file hash) — no claim row
    // exists for it: the fence must NOT apply, registration succeeds.
    recordOperationPaths(app, 'op-snap', [
      {
        relPath: 'ordinary.txt',
        afterIdentity: {
          kind: 'file',
          digest: ordinaryDigest,
          size: 24,
          mode: 420,
          executable: false,
        },
      },
    ]);
    const paths = app
      .statement("SELECT COUNT(*) AS c FROM operation_paths WHERE operation_id = 'op-snap'")
      .get() as { c: number };
    expect(Number(paths.c)).toBe(1); // registration preserved
    // The content store is still empty (nothing was published) and the
    // ordinary file is untouched.
    const storeFiles = readdirSync(contentDir);
    expect(storeFiles).toHaveLength(0);
    expect(existsSync(wsFile)).toBe(true);
  });
});

describe('retention cleanup — content-addressed collision (round-5 P1)', () => {
  it('registers a snapshot identity whose hash matches a registered object that cleanup removed', () => {
    const projectId = newProject();
    const runId = seedRunOnly(projectId);
    // Publish the content object (claim created) and register it (marked;
    // the claim is marked 'registered').
    const digest = publishContent('collision-content');
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
      )
      .run('op-c1', runId, projectId, NOW_ISO);
    recordOperationPaths(app, 'op-c1', [
      {
        relPath: 'c.txt',
        afterIdentity: {
          kind: 'file',
          digest,
          size: 17,
          mode: 420,
          executable: false,
          contentStore: true,
        },
      },
    ]);
    // The reference is reconciled away (F6/owner removes the path row).
    app.statement("DELETE FROM operation_paths WHERE operation_id = 'op-c1'").run();
    // Cleanup removes the object (the permanent registry row remains).
    fileAgePast(digest);
    insertIntent(projectId, [digest]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(summary.digestsRemoved).toEqual([digest]);
    expect(existsSync(join(contentDir, digest))).toBe(false);

    // A normal workspace file happens to contain the SAME bytes (the same
    // hash) — a snapshot identity WITHOUT the store marker: its
    // registration must succeed even though the store object is gone (the
    // fence applies only to marked store references).
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'baseline_snapshot', ?, ?, ?)",
      )
      .run('op-c2', runId, projectId, NOW_ISO);
    recordOperationPaths(app, 'op-c2', [
      {
        relPath: 'same-bytes.txt',
        afterIdentity: { kind: 'file', digest, size: 17, mode: 420, executable: false },
      },
    ]);
    const paths = app
      .statement("SELECT COUNT(*) AS c FROM operation_paths WHERE operation_id = 'op-c2'")
      .get() as { c: number };
    expect(Number(paths.c)).toBe(1); // registration preserved
  });
});

describe('retention cleanup — grace window, retry and bounded failure', () => {
  it('defers objects inside the publication grace window (no attempt burn)', () => {
    const projectId = newProject();
    const digestC = publishContent('grace-content'); // fresh mtime — inside the default grace window
    const intentId = insertIntent(projectId, [digestC]);
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(0);
    expect(summary.pending).toBe(1);
    const row = intentRow(intentId);
    expect(row['status']).toBe('pending');
    expect(row['attempts']).toBe(0); // a grace deferral burns no attempt
    expect(existsSync(join(contentDir, digestC))).toBe(true); // NOT unlinked
    // Once the object ages out, the same intent completes.
    fileAgePast(digestC);
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.completed).toBe(1);
    expect(existsSync(join(contentDir, digestC))).toBe(false);
  });

  it('retries after an interruption and surfaces incomplete cleanup meanwhile', () => {
    const projectId = newProject();
    const digestC = publishContent('retry-content');
    fileAgePast(digestC);
    const intentId = insertIntent(projectId, [digestC]);
    // Block the unlink: a DIRECTORY at the object path (unlink fails).
    rmSync(join(contentDir, digestC));
    mkdirSync(join(contentDir, digestC));
    agePath(join(contentDir, digestC)); // the blocker ages out of the grace window

    const first = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(first.completed).toBe(0);
    expect(first.pending).toBe(1);
    const mid = intentRow(intentId);
    expect(mid['status']).toBe('pending');
    expect(mid['attempts']).toBe(1);
    expect(String(mid['last_error'])).toContain('artifact cleanup failed');

    rmSync(join(contentDir, digestC), { recursive: true, force: true });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.completed).toBe(1);
    expect(intentRow(intentId)['status']).toBe('completed');
  });

  it('surfaces a permanently failing intent as failed after the bounded attempts', () => {
    const projectId = newProject();
    const digestC = publishContent('bounded-content');
    fileAgePast(digestC);
    const intentId = insertIntent(projectId, [digestC]);
    rmSync(join(contentDir, digestC));
    mkdirSync(join(contentDir, digestC)); // keeps failing
    agePath(join(contentDir, digestC));
    for (let i = 0; i < RETENTION_CLEANUP_MAX_ATTEMPTS; i += 1) {
      reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    }
    const row = intentRow(intentId);
    expect(row['status']).toBe('failed');
    expect(row['attempts']).toBe(RETENTION_CLEANUP_MAX_ATTEMPTS);
    expect(String(row['last_error']).length).toBeGreaterThan(0);
    const extra = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(extra.processed).toBe(0);
  });

  it('stops at the first failure (a later digest is untouched until the retry)', () => {
    const projectId = newProject();
    const digestC = publishContent('stop-c');
    const digestD = publishContent('stop-d');
    fileAgePast(digestC);
    fileAgePast(digestD);
    insertIntent(projectId, [digestC, digestD]);
    rmSync(join(contentDir, digestC));
    mkdirSync(join(contentDir, digestC)); // C's unlink fails
    agePath(join(contentDir, digestC));
    const first = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(first.completed).toBe(0);
    expect(existsSync(join(contentDir, digestD))).toBe(true); // D untouched
    rmSync(join(contentDir, digestC), { recursive: true, force: true });
    const second = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(second.completed).toBe(1);
    expect(existsSync(join(contentDir, digestD))).toBe(false);
  });
});

describe('retention cleanup — serialization, restart and protection', () => {
  it('a competing pass that already completed the intent skips (completion never twice)', () => {
    const projectId = newProject();
    const digestC = publishContent('compete-content');
    fileAgePast(digestC);
    const intentId = insertIntent(projectId, [digestC]);
    reconcileRetentionCleanup(app, { actor: 'test', now: NOW }); // pass 1 completes
    // A stale processing of the SAME id (a competing pass that read it
    // while pending) skips — no second completion, no duplicate event.
    const stale = processRetentionCleanupIntent(app, intentId, { actor: 'test', now: NOW });
    expect(stale.outcome).toBe('skipped');
    const completedEvents = app
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_completed'")
      .get() as { c: number };
    expect(Number(completedEvents.c)).toBe(1);
  });

  it('survives a restart (the intent is a durable row; cleanup completes after reopening)', () => {
    const projectId = newProject();
    const digestC = publishContent('restart-content');
    fileAgePast(digestC);
    insertIntent(projectId, [digestC]);
    const dbPath = app.path;
    app.close();
    app = openDatabase({ path: dbPath });
    const summary = reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(summary.completed).toBe(1);
    expect(existsSync(join(contentDir, digestC))).toBe(false);
  });

  it('never touches files outside the proposal-content store (F6-owned protection)', () => {
    const projectId = newProject();
    const digestC = publishContent('f6-content');
    fileAgePast(digestC);
    const snapshotArtifact = join(root, 'data', 'snapshot-fake.bin');
    writeFileSync(snapshotArtifact, 'f6-owned');
    const wsFile = join(root, 'ws-1', 'user-file.txt');
    writeFileSync(wsFile, 'user data');
    insertIntent(projectId, [digestC]);
    reconcileRetentionCleanup(app, { actor: 'test', now: NOW });
    expect(existsSync(join(contentDir, digestC))).toBe(false);
    expect(existsSync(snapshotArtifact)).toBe(true);
    expect(existsSync(wsFile)).toBe(true);
  });

  it('lists intents (newest first) with the project filter', () => {
    const projectId = newProject();
    const other = newProject();
    insertIntent(projectId, []);
    const all = listRetentionCleanupIntents(app);
    expect(all.length).toBe(1);
    expect(all[0]).toMatchObject({ projectId, status: 'pending', attempts: 0 });
    expect(listRetentionCleanupIntents(app, projectId).length).toBe(1);
    expect(listRetentionCleanupIntents(app, other).length).toBe(0);
  });

  it('completes on the real clock (no now injected) and on malformed legacy scope evidence', () => {
    const projectId = newProject();
    const digestC = publishContent('clock-content');
    fileAgePast(digestC);
    insertIntent(projectId, [digestC]);
    seq += 1;
    app
      .statement(
        `INSERT INTO retention_cleanup_intents (project_id, token, scope_json, deleted_json, status, created_at, updated_at) VALUES (?, ?, 'not-json', '{}', 'pending', ?, ?)`,
      )
      .run(projectId, 'legacy-token', NOW_ISO, NOW_ISO);
    const summary = reconcileRetentionCleanup(app, { actor: 'test' });
    expect(summary.completed).toBe(2);
    expect(existsSync(join(contentDir, digestC))).toBe(false);
  });
});
