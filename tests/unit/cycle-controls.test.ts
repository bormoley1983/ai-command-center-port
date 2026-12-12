/**
 * F5-2 cycle controls — flow issues, the ordinary/extended cycle split,
 * durable run-level counters and the terminal-resolution hook.
 *
 * Acceptance-derived (plan F5-2 + ADR 0008 + F5-0 inventory G5):
 * - migration v18: the flow_issues table + runs.cycle_extension + the
 *   one-open-issue-per-(run,type) partial unique index;
 * - flow issues: open at the first extended cycle, one open per
 *   (run, type), resolved on terminal transitions (D7), events
 *   flow_issue.opened / flow_issue.resolved;
 * - the effective budget = REVIEW_CYCLE_LIMIT + cycle_extension
 *   (the counted continuation is durable and visible after restart);
 * - DECISION_KINDS includes the new 'cycle' kind.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { readEvents } from '../../src/server/board/events.js';
import {
  createRun,
  getRun,
  savePlanRevision,
  transitionRun,
  DECISION_KINDS,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import {
  REVIEW_CYCLE_LIMIT,
  runEffectiveCycleBudget,
  reviewLimitReached,
  transitionProposal,
} from '../../src/server/proposals/store.js';
import {
  ensureOpenFlowIssue,
  getOpenFlowIssue,
  listFlowIssues,
  resolveOpenFlowIssues,
} from '../../src/server/review/flow-issues.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;

const ACTOR = 'test-owner';
const CLOCK = (): Date => new Date('2026-12-12T00:00:00.000Z');
const DEPS = { actor: ACTOR, now: CLOCK };

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-cycle-controls-'));
  ({ projectId, cardId } = insertFixtures(app));
  revisionId = undefined;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function insertFixtures(db: AppDatabase): { projectId: number; cardId: number } {
  const projectId = Number(
    db
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-12T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  const cardId = Number(
    db
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  return { projectId, cardId };
}

function newRun(): number {
  const run = createRun(app, { cardId, projectId, goal: 'cycle controls' }, DEPS);
  return run.id;
}

/** A valid plan revision for the run (the proposals FK requires a real row). */
function newPlanRevisionId(runId: number): number {
  const plan: PlanRevisionInput = {
    goal: 'cycle controls',
    steps: [],
    roleAssignments: { coordinator: 'c', worker: 'w', reviewer: 'r' },
    readScope: [],
    commands: [],
  };
  return savePlanRevision(app, { runId, plan }, DEPS).id;
}

let revisionId: number | undefined;
function currentRevisionId(runId: number): number {
  revisionId ??= newPlanRevisionId(runId);
  return revisionId;
}

/** Insert a minimal proposal row directly (store-level budget tests). */
function insertProposal(runId: number, cycleCount = 0, status = 'changes_requested'): string {
  const id = `proposal-${runId}-${cycleCount}-${Math.random().toString(36).slice(2, 8)}`;
  app
    .statement(
      `INSERT INTO proposals
         (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest,
          snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')`,
    )
    .run(
      id,
      runId,
      projectId,
      currentRevisionId(runId),
      status,
      'base-digest',
      'proposal-digest',
      cycleCount,
    );
  return id;
}

describe('migration v18 — cycle controls', () => {
  it('creates the flow_issues table with the closed status vocabulary', () => {
    const row = app
      .statement<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'flow_issues'",
      )
      .get();
    expect(row?.sql).toContain('run_id');
    expect(row?.sql).toContain("CHECK (status IN ('open', 'resolved'))");
  });

  it('enforces at most ONE open flow issue per (run, type)', () => {
    const runId = newRun();
    ensureOpenFlowIssue(
      app,
      { runId, type: 'extended_review_cycle', reason: 'first extended cycle' },
      DEPS,
    );
    // A second OPEN issue of the same type violates the partial unique
    // index — but ensureOpenFlowIssue returns the existing one instead.
    const again = ensureOpenFlowIssue(
      app,
      { runId, type: 'extended_review_cycle', reason: 'again' },
      DEPS,
    );
    expect(again.opened).toBe(false);
    expect(listFlowIssues(app, runId)).toHaveLength(1);
    // A raw second INSERT of the same (run, type) while open fails.
    expect(() =>
      app
        .statement(
          `INSERT INTO flow_issues (run_id, type, status, opened_at, opened_by)
           VALUES (?, 'extended_review_cycle', 'open', '2026-12-12T00:00:00.000Z', ?)`,
        )
        .run(runId, ACTOR),
    ).toThrow();
  });

  it('adds the durable runs.cycle_extension counter (default 0)', () => {
    const runId = newRun();
    const run = getRun(app, runId);
    expect(run?.cycleExtension).toBe(0);
    const row = app
      .statement<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'",
      )
      .get();
    expect(row?.sql).toContain('cycle_extension');
  });
});

describe('flow issues — lifecycle', () => {
  it('opens an issue with its event and exposes the open issue', () => {
    const runId = newRun();
    const result = ensureOpenFlowIssue(
      app,
      { runId, type: 'extended_review_cycle', reason: 'cycle 3 requested' },
      DEPS,
    );
    expect(result.opened).toBe(true);
    expect(result.issue.status).toBe('open');
    expect(result.issue.type).toBe('extended_review_cycle');
    expect(result.issue.reason).toBe('cycle 3 requested');
    const open = getOpenFlowIssue(app, runId, 'extended_review_cycle');
    expect(open?.id).toBe(result.issue.id);
    const events = readEvents(app, { runId }).events;
    const opened = events.filter((event) => event.type === 'flow_issue.opened');
    expect(opened).toHaveLength(1);
    expect(opened[0]?.payload).toMatchObject({
      runId,
      type: 'extended_review_cycle',
      status: 'open',
    });
  });

  it('resolves open issues on a terminal transition and emits the event', () => {
    const runId = newRun();
    // draft -> planning -> awaiting_plan_approval -> executing -> paused
    // -> cancelled: the terminal transition resolves the open issue.
    let version = getRun(app, runId)!.stateVersion;
    for (const to of ['planning', 'awaiting_plan_approval', 'executing'] as const) {
      transitionRun(app, runId, { to, expectedStateVersion: version }, DEPS);
      version += 1;
    }
    transitionRun(
      app,
      runId,
      { to: 'paused', expectedStateVersion: version, resumeState: 'awaiting_plan_approval' },
      DEPS,
    );
    version += 1;
    ensureOpenFlowIssue(app, { runId, type: 'extended_review_cycle' }, DEPS);
    expect(getOpenFlowIssue(app, runId)).toBeDefined();
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: version }, DEPS);
    expect(getOpenFlowIssue(app, runId)).toBeUndefined();
    const resolved = listFlowIssues(app, runId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.status).toBe('resolved');
    expect(resolved[0]?.resolution).toContain('cancelled');
    const events = readEvents(app, { runId }).events;
    expect(events.filter((event) => event.type === 'flow_issue.resolved')).toHaveLength(1);
  });

  it('resolveOpenFlowIssues resolves every open issue of the run', () => {
    const runId = newRun();
    ensureOpenFlowIssue(app, { runId, type: 'extended_review_cycle' }, DEPS);
    const count = resolveOpenFlowIssues(app, runId, 'test resolution', DEPS);
    expect(count).toBe(1);
    expect(getOpenFlowIssue(app, runId)).toBeUndefined();
    // Idempotent: resolving again resolves nothing.
    expect(resolveOpenFlowIssues(app, runId, 'again', DEPS)).toBe(0);
  });

  it('rejects an unknown flow-issue type (application-level vocabulary)', () => {
    const runId = newRun();
    expect(() =>
      ensureOpenFlowIssue(
        app,
        // @ts-expect-error — the type vocabulary is closed at the app level.
        { runId, type: 'not_a_real_type' },
        DEPS,
      ),
    ).toThrow();
  });

  it('works with default deps (no injected clock) and lists every issue of the database', () => {
    const runA = newRun();
    const runB = newRun();
    // No `now` in the deps: the module falls back to the real clock.
    const result = ensureOpenFlowIssue(
      app,
      { runId: runA, type: 'extended_review_cycle' },
      {
        actor: ACTOR,
      },
    );
    expect(result.opened).toBe(true);
    ensureOpenFlowIssue(app, { runId: runB, type: 'extended_review_cycle' }, { actor: ACTOR });
    // listFlowIssues without a run id spans the whole database.
    const all = listFlowIssues(app);
    expect(all).toHaveLength(2);
    expect(all.map((issue) => issue.runId).sort()).toEqual([runA, runB].sort());
    // Resolution also works without an injected clock.
    expect(resolveOpenFlowIssues(app, runA, 'default-clock resolution', { actor: ACTOR })).toBe(1);
    expect(listFlowIssues(app, runA)[0]?.status).toBe('resolved');
  });
});

describe('effective cycle budget — ordinary/extended split + counted continuation', () => {
  it('the effective budget is the base limit plus the durable extension', () => {
    const runId = newRun();
    expect(runEffectiveCycleBudget(app, runId)).toBe(REVIEW_CYCLE_LIMIT);
    app.statement('UPDATE runs SET cycle_extension = 2 WHERE id = ?').run(runId);
    expect(runEffectiveCycleBudget(app, runId)).toBe(REVIEW_CYCLE_LIMIT + 2);
    expect(getRun(app, runId)?.cycleExtension).toBe(2);
  });

  it('the cap check uses the effective budget (a continuation widens it)', () => {
    const runId = newRun();
    // Consume the base budget: 4 units across proposals.
    insertProposal(runId, 2);
    insertProposal(runId, 2);
    const proposalId = insertProposal(runId, 0, 'under_review');
    expect(reviewLimitReached(app, proposalId)).toBe(true);
    // transitionProposal refuses changes_requested at the base cap...
    expect(() => transitionProposal(app, proposalId, { to: 'changes_requested' }, DEPS)).toThrow();
    // ...until an explicit counted continuation widens the budget.
    app.statement('UPDATE runs SET cycle_extension = 1 WHERE id = ?').run(runId);
    expect(reviewLimitReached(app, proposalId)).toBe(false);
    const updated = transitionProposal(app, proposalId, { to: 'changes_requested' }, DEPS);
    expect(updated.cycleCount).toBe(1);
    expect(reviewLimitReached(app, proposalId)).toBe(true);
  });

  it('the extension is durable across a database reopen', () => {
    const dbPath = join(sandboxRoot, 'cycle-controls.db');
    const first = openDatabase({ path: dbPath });
    runMigrations(first, allMigrations);
    const fixtures = insertFixtures(first);
    const run = createRun(
      first,
      { cardId: fixtures.cardId, projectId: fixtures.projectId, goal: 'durable' },
      DEPS,
    );
    first.statement('UPDATE runs SET cycle_extension = 3 WHERE id = ?').run(run.id);
    first.close();
    const second = openDatabase({ path: dbPath });
    runMigrations(second, allMigrations);
    expect(getRun(second, run.id)?.cycleExtension).toBe(3);
    expect(runEffectiveCycleBudget(second, run.id)).toBe(REVIEW_CYCLE_LIMIT + 3);
    second.close();
  });
});

describe('decision vocabulary', () => {
  it('includes the cycle kind (cap decisions are explicit decisions)', () => {
    expect(DECISION_KINDS).toContain('cycle');
  });
});
