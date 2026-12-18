/**
 * F5-5 slice 3 — terminal-history preview + confirmation binding (unit).
 *
 * Covers the queue's slice-3 requirements at the storage layer:
 * eligible terminal scope + affected categories, in-progress and
 * unresolved exclusions (with ADR 0010 §4 reasons), the no-mutation
 * guarantee of the preview, and the confirmation binding — stale after
 * concurrent activity / eligibility change / state change, expired past
 * the TTL, malformed 400, unknown-project 404, cross-project staleness.
 * All fixtures are disposable (in-memory DB + temp dirs).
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
import {
  RETENTION_PREVIEW_TTL_SECONDS,
  previewProjectRetention,
  verifyRetentionPreviewToken,
} from '../../src/server/retention/preview.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);

let app: AppDatabase;
let sandboxRoot: string;
let seq = 0;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-preview-'));
  seq = 0;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

// --- disposable fixtures (direct SQL; every id unique per test) --------

function newProject(): number {
  seq += 1;
  const dir = join(sandboxRoot, `proj-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `preview-${seq}` }, { actor: 'test', now: NOW })
    .id;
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

interface InvocationChain {
  invocationId: string;
  planRevisionId: number;
  proposalId: string;
}

function addRetrySchedule(runId: number, chain: InvocationChain, status: string): void {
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

function tableRowCounts(): Record<string, number> {
  const tables = app
    .statement(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    counts[name] = Number(
      (app.statement(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c,
    );
  }
  return counts;
}

function excludedCount(
  preview: ReturnType<typeof previewProjectRetention>,
  category: string,
): number {
  return preview.excluded.find((entry) => entry.category === category)?.count ?? -1;
}

// --- scope classification -----------------------------------------------

describe('retention preview — scope and categories', () => {
  it('lists eligible terminal runs and counts their affected categories', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    const inProgress = newRun(projectId, 'reviewing');
    addEvent(terminal);
    addEvent(inProgress); // must NOT count as affected
    const chain = addInvocationChain(terminal, projectId, 'settled');
    addUsage(chain.invocationId);
    addRetrySchedule(terminal, chain, 'settled');
    addFlowIssue(terminal, 'resolved');

    const preview = previewProjectRetention(app, projectId, NOW);
    expect(preview.projectId).toBe(projectId);
    expect(preview.eligibleRuns).toEqual([terminal]);
    expect(preview.inProgressRuns).toEqual([inProgress]);
    expect(preview.affected['runs']).toBe(1);
    expect(preview.affected['events']).toBe(1); // only the terminal run's event
    expect(preview.affected['reviewer_invocations']).toBe(1);
    expect(preview.affected['invocation_usage']).toBe(1);
    expect(preview.affected['retry_schedules']).toBe(1);
    expect(preview.affected['flow_issues']).toBe(1);
    expect(excludedCount(preview, 'in_progress_runs')).toBe(1);
    expect(excludedCount(preview, 'unresolved_invocations')).toBe(0);
  });

  it('a project without terminal runs has an empty deletable scope', () => {
    const projectId = newProject();
    newRun(projectId, 'reviewing');
    const preview = previewProjectRetention(app, projectId, NOW);
    expect(preview.eligibleRuns).toEqual([]);
    expect(preview.affected['runs']).toBe(0);
    expect(excludedCount(preview, 'in_progress_runs')).toBe(1);
  });

  it('excludes unresolved invocations under a terminal run (barrier + evidence + bridge)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    const chain = addInvocationChain(terminal, projectId, 'cancelling');
    addUsage(chain.invocationId);
    addBridgeRow(terminal, chain.invocationId);

    const preview = previewProjectRetention(app, projectId, NOW);
    expect(preview.affected['reviewer_invocations']).toBe(0);
    expect(preview.affected['invocation_usage']).toBe(0);
    expect(excludedCount(preview, 'unresolved_invocations')).toBe(1);
    expect(excludedCount(preview, 'dispatch_bridge')).toBe(1);
    // The exclusion carries the ADR reason.
    const entry = preview.excluded.find((e) => e.category === 'unresolved_invocations');
    expect(entry?.reason).toContain('remote-settlement barrier');
  });

  it('excludes pending retry schedules, open flow issues, outage records and command-safety rows with reasons', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    const retryChain = addInvocationChain(terminal, projectId, 'settled');
    addRetrySchedule(terminal, retryChain, 'scheduled');
    addFlowIssue(terminal, 'open');
    addOutageRecord(terminal);
    addReservation(terminal, projectId);
    addOperation(terminal, projectId);

    const preview = previewProjectRetention(app, projectId, NOW);
    expect(preview.affected['retry_schedules']).toBe(0);
    expect(preview.affected['flow_issues']).toBe(0);
    expect(excludedCount(preview, 'pending_retry_schedules')).toBe(1);
    expect(excludedCount(preview, 'open_flow_issues')).toBe(1);
    expect(excludedCount(preview, 'outage_chain_records')).toBe(1);
    expect(excludedCount(preview, 'reservations')).toBe(1);
    expect(excludedCount(preview, 'operations')).toBe(1);
    for (const entry of preview.excluded) {
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('retention preview — read-only guarantee', () => {
  it('the preview mutates nothing (every table count + the schema marker unchanged)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const chain = addInvocationChain(terminal, projectId, 'settled');
    addUsage(chain.invocationId);

    const before = tableRowCounts();
    const beforeMarker = (
      app.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get() as {
        value: string;
      }
    ).value;
    previewProjectRetention(app, projectId, NOW);
    previewProjectRetention(app, projectId, NOW); // twice — still nothing
    expect(tableRowCounts()).toEqual(before);
    expect(
      (
        app.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get() as {
          value: string;
        }
      ).value,
    ).toBe(beforeMarker);
  });
});

describe('retention preview — confirmation binding', () => {
  it('verifies against unchanged state within the TTL', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const preview = previewProjectRetention(app, projectId, NOW);
    expect(verifyRetentionPreviewToken(app, projectId, preview.token, NOW)).toEqual({
      valid: true,
      projectId,
      issuedAt: NOW_ISO,
    });
  });

  it('is stale after concurrent new activity (a new event on any run of the project)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const preview = previewProjectRetention(app, projectId, NOW);
    addEvent(terminal); // concurrent activity
    let error: unknown;
    try {
      verifyRetentionPreviewToken(app, projectId, preview.token, NOW);
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(String((error as Error).message)).toContain('stale');
  });

  it('is stale after an eligibility change (a new terminal run appears)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const preview = previewProjectRetention(app, projectId, NOW);
    newRun(projectId, 'cancelled'); // eligibility change
    expect(() => verifyRetentionPreviewToken(app, projectId, preview.token, NOW)).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
  });

  it('is stale after a state change (an in-progress run becomes terminal)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    const inProgress = newRun(projectId, 'reviewing');
    addEvent(terminal);
    addEvent(inProgress);
    const preview = previewProjectRetention(app, projectId, NOW);
    app.statement("UPDATE runs SET state = 'accepted' WHERE id = ?").run(inProgress);
    expect(() => verifyRetentionPreviewToken(app, projectId, preview.token, NOW)).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
  });

  it('is stale for a different project (the token is project-bound)', () => {
    const projectA = newProject();
    const projectB = newProject();
    const runA = newRun(projectA, 'accepted');
    addEvent(runA);
    const preview = previewProjectRetention(app, projectA, NOW);
    expect(() => verifyRetentionPreviewToken(app, projectB, preview.token, NOW)).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
  });

  it('is unaffected by activity in OTHER projects (isolation)', () => {
    const projectA = newProject();
    const projectB = newProject();
    const runA = newRun(projectA, 'accepted');
    const runB = newRun(projectB, 'accepted');
    addEvent(runA);
    const preview = previewProjectRetention(app, projectA, NOW);
    addEvent(runB); // concurrent activity in another project
    expect(verifyRetentionPreviewToken(app, projectA, preview.token, NOW).valid).toBe(true);
  });

  it('expires past the TTL', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const preview = previewProjectRetention(app, projectId, NOW);
    const later = (): Date =>
      new Date(Date.parse(NOW_ISO) + (RETENTION_PREVIEW_TTL_SECONDS + 1) * 1000);
    let error: unknown;
    try {
      verifyRetentionPreviewToken(app, projectId, preview.token, later);
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(409);
    expect(String((error as Error).message)).toContain('expired');
  });

  it('rejects a future issuedAt as stale', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    const future = (): Date => new Date(Date.parse(NOW_ISO) + 3_600_000);
    const preview = previewProjectRetention(app, projectId, future);
    expect(() => verifyRetentionPreviewToken(app, projectId, preview.token, NOW)).toThrowError(
      expect.objectContaining({ statusCode: 409 }),
    );
  });

  it('rejects malformed tokens with a typed 400', () => {
    const projectId = newProject();
    for (const bad of ['', 'no-colon', `${NOW_ISO}:zz`, `${NOW_ISO}:`]) {
      let error: unknown;
      try {
        verifyRetentionPreviewToken(app, projectId, bad, NOW);
      } catch (err) {
        error = err;
      }
      expect((error as { statusCode?: number }).statusCode).toBe(400);
    }
  });

  it('uses the real clock when no now is injected (preview + verify)', () => {
    const projectId = newProject();
    const terminal = newRun(projectId, 'accepted');
    addEvent(terminal);
    // No `now` argument: the default real-clock arrows run.
    const preview = previewProjectRetention(app, projectId);
    expect(preview.generatedAt).toBeTruthy();
    expect(verifyRetentionPreviewToken(app, projectId, preview.token).valid).toBe(true);
  });

  it('rejects a token with a valid hex digest but an unparseable issuedAt (400)', () => {
    const projectId = newProject();
    let error: unknown;
    try {
      verifyRetentionPreviewToken(app, projectId, `not-a-date:${'0'.repeat(64)}`, NOW);
    } catch (err) {
      error = err;
    }
    expect((error as { statusCode?: number }).statusCode).toBe(400);
  });

  it('unknown projects are typed 404s on both paths', () => {
    let previewError: unknown;
    try {
      previewProjectRetention(app, 999_999, NOW);
    } catch (err) {
      previewError = err;
    }
    expect((previewError as { statusCode?: number }).statusCode).toBe(404);
    let verifyError: unknown;
    try {
      verifyRetentionPreviewToken(app, 999_999, `${NOW_ISO}:${'0'.repeat(64)}`, NOW);
    } catch (err) {
      verifyError = err;
    }
    expect((verifyError as { statusCode?: number }).statusCode).toBe(404);
  });
});
