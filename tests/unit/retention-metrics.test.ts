/**
 * F5-5 slice 5 — metrics + flow-issue reconciliation after deletion.
 *
 * The queue's slice-5 requirement: "Verify task, project, and
 * cross-project metrics plus relevant flow-issue views against retained
 * state and events." After a committed scoped deletion, the F5-4 read
 * models (readMetricsInputs + projectMetrics; readFlowIssueEvents +
 * buildFlowIssueView) must reconcile against the RETAINED state: the
 * deleted run's history contributes nothing, retained runs (in-progress
 * and other projects) project correctly, and the flow-issue view shows
 * exactly the retained issues (open on retained runs, resolved on
 * retained history) — never the deleted ones, never invented zeros.
 * All fixtures are disposable.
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
import { readFlowIssueEvents, readMetricsInputs } from '../../src/server/metrics/adapter.js';
import { projectMetrics } from '../../src/server/metrics/projection.js';
import { buildFlowIssueView } from '../../src/server/metrics/flow-issues.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);

let app: AppDatabase;
let sandboxRoot: string;
let seq = 0;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-metrics-recon-'));
  seq = 0;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function newProject(alias: string): number {
  seq += 1;
  const dir = join(sandboxRoot, `proj-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias }, { actor: 'test', now: NOW }).id;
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

function addEvent(
  runId: number,
  type = 'run.transitioned',
  payload: Record<string, unknown> = {},
): void {
  seq += 1;
  app
    .statement(
      'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
    )
    .run(`evt-${seq}-${runId}`, type, NOW_ISO, 'test', JSON.stringify(payload), runId);
}

function addFlowIssue(runId: number, status: 'open' | 'resolved', flowIssueId: number): void {
  app
    .statement(
      "INSERT INTO flow_issues (run_id, type, status, opened_at, opened_by) VALUES (?, 'extended_loop', ?, ?, 'test')",
    )
    .run(runId, status, NOW_ISO);
  seq += 1;
  app
    .statement(
      'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
    )
    .run(
      `evt-fi-${seq}`,
      'flow_issue.opened',
      NOW_ISO,
      'test',
      JSON.stringify({
        flowIssueId,
        type: 'extended_loop',
        status: 'open',
        reason: 'extended loop',
      }),
      runId,
    );
  if (status === 'resolved') {
    seq += 1;
    app
      .statement(
        'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
      )
      .run(
        `evt-fi-${seq}`,
        'flow_issue.resolved',
        NOW_ISO,
        'test',
        JSON.stringify({
          flowIssueId,
          type: 'extended_loop',
          status: 'resolved',
          resolution: 'reconciled',
        }),
        runId,
      );
  }
}

/** Seed: project A (deletable terminal + in-progress), project B (terminal). */
function seed(): { projectA: number; projectB: number; a1: number; a2: number; b1: number } {
  const projectA = newProject('recon-a');
  const projectB = newProject('recon-b');
  const a1 = newRun(projectA, 'accepted'); // deletable terminal
  const a2 = newRun(projectA, 'reviewing'); // in progress — retained
  const b1 = newRun(projectB, 'accepted'); // other project — retained
  // Valid transition evidence (from/to) so the projection can bound each
  // run's history: terminal runs close, the in-progress run stays PARTIAL.
  addEvent(a1, 'run.transitioned', { runId: a1, from: 'draft', to: 'accepted' });
  addEvent(a2, 'run.transitioned', { runId: a2, from: 'draft', to: 'reviewing' });
  addEvent(b1, 'run.transitioned', { runId: b1, from: 'draft', to: 'accepted' });
  addEvent(a1, 'review.recorded'); // counted event — deleted with a1's history
  addEvent(b1, 'review.recorded'); // counted event — retained with b1
  addFlowIssue(a1, 'resolved', 101); // resolved on the DELETABLE run
  addFlowIssue(a2, 'open', 102); // open on the RETAINED in-progress run
  addFlowIssue(b1, 'resolved', 103); // resolved on the OTHER project
  return { projectA, projectB, a1, a2, b1 };
}

describe('metrics reconciliation after deletion', () => {
  it('task/project/global metrics reconcile against the retained state', () => {
    const { projectA, projectB, a1, a2, b1 } = seed();
    const token = previewProjectRetention(app, projectA, NOW).token;
    deleteProjectRetentionHistory(app, projectA, token, { actor: 'test', now: NOW });

    const inputs = readMetricsInputs(app);
    const runIds = inputs.map((input) => input.runId).sort();
    // The deleted run contributes nothing; retained runs project.
    expect(runIds).toEqual([String(a2), String(b1)].sort());
    expect(runIds).not.toContain(String(a1));

    const projection = projectMetrics(inputs, NOW_ISO);
    expect(projection.tasks.map((task) => task.runId).sort()).toEqual(
      [String(a2), String(b1)].sort(),
    );
    expect(projection.projects).toHaveLength(2);
    const projectAView = projection.projects.find((scope) => scope.projectId === String(projectA));
    const projectBView = projection.projects.find((scope) => scope.projectId === String(projectB));
    expect(projectAView?.runCount).toBe(1); // only the in-progress run
    expect(projectBView?.runCount).toBe(1); // the other project is intact
    expect(projection.global.runCount).toBe(2);
    // The retained in-progress run is PARTIAL (never complete fact).
    expect(projectAView?.partialRunCount).toBe(1);
    expect(projectBView?.partialRunCount).toBe(0);
    // Event counters reconcile against RETAINED events only: a1's
    // review.recorded event is gone with its history; b1's survives.
    expect(projection.global.counts).toEqual({ reviewCycles: 1, workerHandoffs: 0, retries: 0 });
  });

  it('the flow-issue view reconciles against the retained events', () => {
    const { projectA, a1, a2, b1 } = seed();
    const token = previewProjectRetention(app, projectA, NOW).token;
    deleteProjectRetentionHistory(app, projectA, token, { actor: 'test', now: NOW });

    const view = buildFlowIssueView(readFlowIssueEvents(app), NOW_ISO);
    const byRun = new Map(view.map((row) => [row.runId, row]));
    // The deletable run's resolved issue is GONE with its history.
    expect(byRun.has(String(a1))).toBe(false);
    // The retained in-progress run's OPEN issue is visible (unresolved).
    expect(byRun.get(String(a2))?.status).toBe('open');
    expect(byRun.get(String(a2))?.issueId).toBe('102');
    // The other project's resolved issue is retained (resolution evidence).
    expect(byRun.get(String(b1))?.status).toBe('resolved');
    expect(byRun.get(String(b1))?.resolution).toBe('reconciled');
    expect(view).toHaveLength(2);
  });

  it('reconciliation is stable across a replay of the projection (no invented zeros)', () => {
    const { projectA } = seed();
    const token = previewProjectRetention(app, projectA, NOW).token;
    deleteProjectRetentionHistory(app, projectA, token, { actor: 'test', now: NOW });
    const first = projectMetrics(readMetricsInputs(app), NOW_ISO);
    const second = projectMetrics(readMetricsInputs(app), NOW_ISO);
    expect(second).toEqual(first);
    // A project with no retained runs projects as empty — never as zeros
    // standing in for deleted fact.
    const emptyProject = newProject('recon-empty');
    const emptyView = projectMetrics(readMetricsInputs(app), NOW_ISO);
    expect(
      emptyView.projects.find((scope) => scope.projectId === String(emptyProject)),
    ).toBeUndefined();
  });
});
