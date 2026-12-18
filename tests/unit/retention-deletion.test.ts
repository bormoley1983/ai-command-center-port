/**
 * F5-5 slice 4 — scoped deletion executor (unit).
 *
 * Covers the queue's slice-4 requirements at the storage layer:
 * boundary revalidation (stale/expired/malformed/unknown-project
 * rejected BEFORE any deletion), the FK-safe deletion of the affected
 * categories, preservation of unresolved operations + recovery evidence
 * + non-terminal history + protected run rows (with their preserved
 * proposals/plan revisions), the durable cleanup intent committed in the
 * SAME transaction (atomic: a transactional failure deletes nothing and
 * records no intent; a retry with the unchanged state succeeds),
 * concurrent-confirmation rejection, idempotency-surface untouched, and
 * out-of-scope retention (other projects, app-level tables).
 * All fixtures are disposable (in-memory/temp DBs, direct SQL seeds).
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
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-deletion-'));
  seq = 0;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

// --- disposable fixtures (same vocabulary as the preview tests) --------

function newProject(): number {
  seq += 1;
  const dir = join(sandboxRoot, `proj-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `del-${seq}` }, { actor: 'test', now: NOW }).id;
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

function addEvent(runId: number, type = 'run.transitioned'): void {
  seq += 1;
  app
    .statement(
      'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
    )
    .run(`evt-${seq}-${runId}`, type, NOW_ISO, 'test', '{}', runId);
}

function addInvocationChain(
  runId: number,
  projectId: number,
  status: string,
): { invocationId: string; planRevisionId: number; proposalId: string } {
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
    .run(proposalId, runId, projectId, planRevisionId, 'base', 'digest', NOW_ISO, NOW_ISO);
  seq += 1;
  const invocationId = `inv-${seq}`;
  app
    .statement(
      'INSERT INTO reviewer_invocations (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias, route_model, route_classification, operator_confirmed_local, settings_revision, status, dispatched_at, service_instance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)',
    )
    .run(
      invocationId,
      runId,
      proposalId,
      'digest',
      planRevisionId,
      'reviewer',
      'alias',
      'model',
      'classification',
      status,
      NOW_ISO,
      `si-${seq}`,
    );
  return { invocationId, planRevisionId, proposalId };
}

function addUsage(invocationId: string, status = 'recorded'): void {
  app
    .statement('INSERT INTO invocation_usage (invocation_id, status, recorded_at) VALUES (?, ?, ?)')
    .run(invocationId, status, NOW_ISO);
}

function addRetrySchedule(
  runId: number,
  chain: { proposalId: string; planRevisionId: number },
  status: string,
): void {
  app
    .statement(
      'INSERT INTO reviewer_retry_schedule (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number, phase, route_alias, route_model, route_classification, operator_confirmed_local, settings_revision, next_attempt_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)',
    )
    .run(
      runId,
      chain.proposalId,
      'digest',
      chain.planRevisionId,
      'reviewer',
      'retry',
      'alias',
      'model',
      'classification',
      NOW_ISO,
      status,
      NOW_ISO,
      NOW_ISO,
    );
}

function addFlowIssue(runId: number, status: 'open' | 'resolved'): void {
  app
    .statement(
      "INSERT INTO flow_issues (run_id, type, status, opened_at, opened_by) VALUES (?, 'extended_loop', ?, ?, 'test')",
    )
    .run(runId, status, NOW_ISO);
}

function addReservation(runId: number, projectId: number): void {
  seq += 1;
  app
    .statement(
      'INSERT INTO reservations (project_id, run_id, root_path, acquired_at) VALUES (?, ?, ?, ?)',
    )
    .run(projectId, runId, join(sandboxRoot, `res-${seq}`), NOW_ISO);
}

function addOperation(runId: number, projectId: number): void {
  app
    .statement(
      "INSERT INTO operations (kind, run_id, project_id, intent_at) VALUES ('command', ?, ?, ?)",
    )
    .run(runId, projectId, NOW_ISO);
}

function addOutageRecord(runId: number): void {
  app
    .statement(
      "INSERT INTO reviewer_outage_chain_records (run_id, disposition, created_at) VALUES (?, 'recorded', ?)",
    )
    .run(runId, NOW_ISO);
}

function addBridgeRow(runId: number, invocationId: string): void {
  app
    .statement(
      'INSERT INTO reviewer_dispatch_bridge (run_id, invocation_id, created_at) VALUES (?, ?, ?)',
    )
    .run(runId, invocationId, NOW_ISO);
}

function count(table: string, where = '1=1', params: Array<number | string> = []): number {
  return Number(
    (
      app.statement(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...params) as {
        c: number;
      }
    ).c,
  );
}

function rowCount(table: string): number {
  return count(table);
}

function previewToken(projectId: number): string {
  return previewProjectRetention(app, projectId, NOW).token;
}

// --- the confirmed deletion ---------------------------------------------

describe('scoped deletion — the confirmed deletion', () => {
  it('deletes the affected categories, preserves excluded records, commits intent + event atomically', () => {
    const projectId = newProject();
    const clean = newRun(projectId, 'accepted'); // deletable terminal run
    addEvent(clean);
    const cleanChain = addInvocationChain(clean, projectId, 'settled');
    addUsage(cleanChain.invocationId);
    addRetrySchedule(clean, cleanChain, 'settled');
    addFlowIssue(clean, 'resolved');

    const protectedRun = newRun(projectId, 'cancelled'); // terminal but PROTECTED
    addEvent(protectedRun);
    const unresolvedChain = addInvocationChain(protectedRun, projectId, 'cancelling');
    addUsage(unresolvedChain.invocationId);
    addBridgeRow(protectedRun, unresolvedChain.invocationId);

    const inProgress = newRun(projectId, 'reviewing'); // never in scope
    addEvent(inProgress);

    const otherProject = newProject();
    const otherRun = newRun(otherProject, 'accepted');
    addEvent(otherRun);

    const idempotencyBefore = rowCount('idempotency_keys');
    const token = previewToken(projectId);
    const result = deleteProjectRetentionHistory(app, projectId, token, {
      actor: 'test',
      now: NOW,
    });

    // The clean run's history is gone; the run row too.
    expect(result.deletedRuns).toEqual([clean]);
    expect(result.protectedRuns).toEqual([protectedRun]);
    expect(count('runs', 'id = ? OR id = ?', [clean, protectedRun])).toBe(1); // only the protected run survives
    expect(count('events', 'run_id = ?', [clean])).toBe(0);
    expect(count('reviewer_invocations', 'id = ?', [cleanChain.invocationId])).toBe(0);
    expect(count('invocation_usage', 'invocation_id = ?', [cleanChain.invocationId])).toBe(0);
    expect(count('flow_issues', 'run_id = ? AND status = ?', [clean, 'resolved'])).toBe(0);
    // The protected run keeps its row + its unresolved invocation + usage + bridge;
    // its deletable events are still deleted (eligible scope).
    expect(count('reviewer_invocations', 'id = ?', [unresolvedChain.invocationId])).toBe(1);
    expect(count('invocation_usage', 'invocation_id = ?', [unresolvedChain.invocationId])).toBe(1);
    expect(
      count('reviewer_dispatch_bridge', 'invocation_id = ?', [unresolvedChain.invocationId]),
    ).toBe(1);
    expect(count('events', 'run_id = ?', [protectedRun])).toBe(0);
    // In-progress history untouched.
    expect(count('events', 'run_id = ?', [inProgress])).toBe(1);
    // Other project untouched.
    expect(count('runs', 'id = ?', [otherRun])).toBe(1);
    expect(count('events', 'run_id = ?', [otherRun])).toBe(1);
    // The durable cleanup intent committed in the same transaction.
    const intent = app
      .statement('SELECT * FROM retention_cleanup_intents WHERE project_id = ?')
      .get(projectId) as Record<string, unknown>;
    expect(intent['status']).toBe('pending');
    expect(intent['token']).toBe(token);
    expect(JSON.parse(String(intent['scope_json']))).toMatchObject({
      eligibleRuns: [clean, protectedRun],
    });
    expect(JSON.parse(String(intent['deleted_json']))).toMatchObject({ runs: 1 });
    expect(result.cleanupIntentId).toBe(Number(intent['id']));
    // The started event (reserved vocabulary) committed with it.
    const started = app
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_started'")
      .get() as { c: number };
    expect(Number(started.c)).toBe(1);
    // The idempotency surface is untouched.
    expect(rowCount('idempotency_keys')).toBe(idempotencyBefore);
  });

  it('protects proposals/plan revisions referenced by preserved records', () => {
    const projectId = newProject();
    const runWithPending = newRun(projectId, 'accepted');
    const pendingChain = addInvocationChain(runWithPending, projectId, 'settled');
    addRetrySchedule(runWithPending, pendingChain, 'scheduled'); // preserves the proposal + plan revision + run
    const cleanRun = newRun(projectId, 'accepted');
    const cleanChain = addInvocationChain(cleanRun, projectId, 'settled');

    const token = previewToken(projectId);
    const result = deleteProjectRetentionHistory(app, projectId, token, {
      actor: 'test',
      now: NOW,
    });

    expect(result.protectedRuns).toEqual([runWithPending]);
    expect(result.deletedRuns).toEqual([cleanRun]);
    // The preserved proposal + plan revision survive; the clean run's do not.
    expect(count('proposals', 'id = ?', [pendingChain.proposalId])).toBe(1);
    expect(count('plan_revisions', 'id = ?', [pendingChain.planRevisionId])).toBe(1);
    expect(count('proposals', 'id = ?', [cleanChain.proposalId])).toBe(0);
    expect(count('plan_revisions', 'id = ?', [cleanChain.planRevisionId])).toBe(0);
    expect(count('reviewer_retry_schedule', 'proposal_id = ?', [pendingChain.proposalId])).toBe(1);
  });

  it('preserves command-safety records and recovery evidence under terminal runs', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    addReservation(runId, projectId);
    addOperation(runId, projectId);
    addOutageRecord(runId);

    const token = previewToken(projectId);
    deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });

    expect(count('runs', 'id = ?', [runId])).toBe(1); // protected by the preserved records
    expect(count('events', 'run_id = ?', [runId])).toBe(0); // its deletable events are gone
    expect(count('reservations', 'run_id = ?', [runId])).toBe(1);
    expect(count('operations', 'run_id = ?', [runId])).toBe(1);
    expect(count('reviewer_outage_chain_records', 'run_id = ?', [runId])).toBe(1);
  });
});

describe('scoped deletion — review evidence protection (slice-5 fix)', () => {
  it('protects proposals referenced by reviews (the reviews FK) — the deletion succeeds instead of failing on the constraint', () => {
    const projectId = newProject();
    const reviewed = newRun(projectId, 'accepted');
    const reviewedChain = addInvocationChain(reviewed, projectId, 'settled');
    // A review references the proposal (FK NO ACTION): the review evidence
    // survives, so the proposal + its plan revision + the run row must too.
    app
      .statement(
        'INSERT INTO reviews (proposal_id, proposal_digest, reviewer_model, outcome, findings, observed_check_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(reviewedChain.proposalId, 'digest', 'model-x', 'passed', '[]', '[]', NOW_ISO);
    const clean = newRun(projectId, 'accepted');
    const cleanChain = addInvocationChain(clean, projectId, 'settled');

    const token = previewToken(projectId);
    const result = deleteProjectRetentionHistory(app, projectId, token, {
      actor: 'test',
      now: NOW,
    });

    expect(result.protectedRuns).toEqual([reviewed]);
    expect(result.deletedRuns).toEqual([clean]);
    expect(count('proposals', 'id = ?', [reviewedChain.proposalId])).toBe(1);
    expect(count('plan_revisions', 'id = ?', [reviewedChain.planRevisionId])).toBe(1);
    expect(count('reviews', 'proposal_id = ?', [reviewedChain.proposalId])).toBe(1);
    expect(count('proposals', 'id = ?', [cleanChain.proposalId])).toBe(0);
    expect(count('plan_revisions', 'id = ?', [cleanChain.planRevisionId])).toBe(0);
  });
});

describe('scoped deletion — content identity capture', () => {
  it('records only real hex digests from the path identities (null/malformed/non-string/non-hex are skipped)', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    // An operation whose path identities carry every edge shape.
    app
      .statement(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
      )
      .run('op-edges', runId, projectId, NOW_ISO);
    const validHex = 'f'.repeat(64);
    app
      .statement(
        'INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity) VALUES (?, ?, ?, ?)',
      )
      .run(
        'op-edges',
        'edges.txt',
        null, // NULL identity: no evidence
        JSON.stringify({ kind: 'file', digest: validHex }),
      );
    app
      .statement(
        'INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity) VALUES (?, ?, ?, ?)',
      )
      .run('op-edges', 'edges2.txt', 'not-json{{', JSON.stringify({ kind: 'file', digest: 42 }));
    app
      .statement(
        'INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity) VALUES (?, ?, ?, ?)',
      )
      .run(
        'op-edges',
        'edges3.txt',
        JSON.stringify({ kind: 'file', digest: 'not-hex' }),
        JSON.stringify({ kind: 'absent' }),
      );

    const token = previewToken(projectId);
    deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
    const scope = JSON.parse(
      (
        app
          .statement('SELECT scope_json FROM retention_cleanup_intents WHERE project_id = ?')
          .get(projectId) as { scope_json: string }
      ).scope_json,
    );
    expect(scope.deletedDigests).toEqual([validHex]);
  });
});

describe('scoped deletion — boundary revalidation', () => {
  it('rejects a stale token (concurrent activity) and deletes nothing', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    const token = previewToken(projectId);
    addEvent(runId); // concurrent activity after the preview

    let error: unknown;
    try {
      deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(count('runs', 'id = ?', [runId])).toBe(1);
    expect(rowCount('retention_cleanup_intents')).toBe(0);
  });

  it('rejects an expired token and deletes nothing', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    const token = previewToken(projectId);
    const later = (): Date => new Date(Date.parse(NOW_ISO) + 901_000);
    let error: unknown;
    try {
      deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: later });
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(count('runs', 'id = ?', [runId])).toBe(1);
    expect(rowCount('retention_cleanup_intents')).toBe(0);
  });

  it('rejects a future issuedAt (409 stale) and deletes nothing', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    const future = (): Date => new Date(Date.parse(NOW_ISO) + 3_600_000);
    const token = previewProjectRetention(app, projectId, future).token;
    let error: unknown;
    try {
      deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(String((error as Error).message)).toContain('future');
    expect(count('runs', 'id = ?', [runId])).toBe(1);
    expect(rowCount('retention_cleanup_intents')).toBe(0);
  });

  it('rejects a cross-project token, an unknown project (404) and a malformed token (400)', () => {
    const projectA = newProject();
    const projectB = newProject();
    const runA = newRun(projectA, 'accepted');
    addEvent(runA);
    const token = previewToken(projectA);
    let crossError: unknown;
    try {
      deleteProjectRetentionHistory(app, projectB, token, { actor: 'test', now: NOW });
    } catch (err) {
      crossError = err;
    }
    expect((crossError as { statusCode?: number }).statusCode).toBe(409);
    let unknownError: unknown;
    try {
      deleteProjectRetentionHistory(app, 999_999, token, { actor: 'test', now: NOW });
    } catch (err) {
      unknownError = err;
    }
    expect((unknownError as { statusCode?: number }).statusCode).toBe(404);
    let malformedError: unknown;
    try {
      deleteProjectRetentionHistory(app, projectA, 'garbage', { actor: 'test', now: NOW });
    } catch (err) {
      malformedError = err;
    }
    expect((malformedError as { statusCode?: number }).statusCode).toBe(400);
    expect(count('runs', 'id = ?', [runA])).toBe(1);
  });

  it('rejects a second (concurrent) confirmation with the same token', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    const token = previewToken(projectId);
    deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
    let error: unknown;
    try {
      deleteProjectRetentionHistory(app, projectId, token, { actor: 'test', now: NOW });
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(rowCount('retention_cleanup_intents')).toBe(1); // only the first committed
  });
});

describe('scoped deletion — clock defaults', () => {
  it('commits with the real clock when no now is injected (and records the started event)', () => {
    const projectId = newProject();
    const runId = newRun(projectId, 'accepted');
    addEvent(runId);
    // No `now` anywhere: the preview, the boundary revalidation and the
    // event append all run on the default real clock.
    const token = previewProjectRetention(app, projectId).token;
    const result = deleteProjectRetentionHistory(app, projectId, token, { actor: 'test' });
    expect(result.deletedRuns).toEqual([runId]);
    expect(result.cleanupIntentId).toBeGreaterThan(0);
    const started = app
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_started'")
      .get() as { c: number };
    expect(Number(started.c)).toBe(1);
  });
});

describe('scoped deletion — transactional failure and retry', () => {
  it('a transactional failure deletes nothing, records no intent, and the retry with the unchanged state succeeds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acc-deletion-lock-'));
    const dbPath = join(dir, 'deletion.db');
    let lockedApp: AppDatabase | undefined;
    let blocker: AppDatabase | undefined;
    try {
      // A short busy_timeout keeps the lock failure fast and deterministic.
      lockedApp = openDatabase({ path: dbPath, busyTimeoutMs: 50 });
      runMigrations(lockedApp, allMigrations);
      // The project root must not hold the app's private state — register
      // a subdirectory, keeping the DB file outside any project root.
      const projectDir = join(dir, 'ws');
      mkdirSync(projectDir, { recursive: true });
      const projectId = registerProject(
        lockedApp,
        { path: projectDir, alias: 'locked' },
        {
          actor: 'test',
          now: NOW,
          // Isolate the sandbox: the file-backed DB's directory holds the
          // app's private state, so the protected directory is pinned
          // away from the project root (the deps override exists for this).
          privateDataDir: join(dir, 'private'),
        },
      ).id;
      seq += 1;
      const cardId = Number(
        lockedApp
          .statement(
            "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
          )
          .run(projectId, 'card', NOW_ISO, NOW_ISO).lastInsertRowid,
      );
      const runId = Number(
        lockedApp
          .statement(
            'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(cardId, projectId, 'goal', 'accepted', NOW_ISO, NOW_ISO).lastInsertRowid,
      );
      lockedApp
        .statement(
          'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
        )
        .run(`evt-${runId}`, 'run.transitioned', NOW_ISO, 'test', '{}', runId);
      const token = previewProjectRetention(lockedApp, projectId, NOW).token;
      const tokenOnLocked = token;

      // A second connection (the project's own driver) holds the write
      // lock: the deletion's BEGIN IMMEDIATE cannot proceed and the whole
      // transaction fails.
      blocker = openDatabase({ path: dbPath });
      blocker.exec('BEGIN IMMEDIATE');
      let error: unknown;
      try {
        deleteProjectRetentionHistory(lockedApp, projectId, tokenOnLocked, {
          actor: 'test',
          now: NOW,
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      // Atomic: nothing deleted, no intent recorded.
      expect(
        Number(
          (
            lockedApp.statement('SELECT COUNT(*) AS c FROM runs WHERE id = ?').get(runId) as {
              c: number;
            }
          ).c,
        ),
      ).toBe(1);
      expect(
        Number(
          (
            lockedApp.statement('SELECT COUNT(*) AS c FROM retention_cleanup_intents').get() as {
              c: number;
            }
          ).c,
        ),
      ).toBe(0);

      // Release the lock: the retry with the unchanged state + same token succeeds.
      blocker.exec('ROLLBACK');
      blocker.close();
      blocker = undefined;
      const result = deleteProjectRetentionHistory(lockedApp, projectId, tokenOnLocked, {
        actor: 'test',
        now: NOW,
      });
      expect(result.deletedRuns).toEqual([runId]);
      expect(
        Number(
          (
            lockedApp.statement('SELECT COUNT(*) AS c FROM runs WHERE id = ?').get(runId) as {
              c: number;
            }
          ).c,
        ),
      ).toBe(0);
    } finally {
      blocker?.close();
      lockedApp?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
