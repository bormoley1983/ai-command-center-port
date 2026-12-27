/**
 * P03 attempt-4: worker-proposal materialization — recorded file
 * intents from frozen write steps, plan-derived analysis otherwise,
 * fail-closed without a frozen revision.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { applyDecision } from '../../src/server/runs/planner.js';
import { materializeWorkerProposal } from '../../src/server/launch/worker-proposal.js';

let app: AppDatabase;

function seedPlan(steps: unknown[]): void {
  const now = '2026-12-26T00:00:00.000Z';
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES (?,?,?,?,1,?,1)',
    )
    .run('P', '/tmp/p', 1, now, 'manual');
  app
    .statement(
      "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T','todo',1,?,?)",
    )
    .run(now, now);
  app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g','awaiting_plan_approval',3,?,?)",
    )
    .run(now, now);
  app
    .statement(
      'INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,?,?,?,?,?,?)',
    )
    .run('g', JSON.stringify(steps), '{}', '{}', '[]', now);
}

function freezeAndExecute(): void {
  applyDecision(
    app,
    { runId: 1, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
    { actor: 'owner' },
  );
  app.statement("UPDATE runs SET state = 'executing' WHERE id = 1").run();
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});

afterEach(() => app.close());

describe('materializeWorkerProposal', () => {
  it('records file intents from write steps and deduplicates repeated changes', () => {
    const change = { operation: 'create', path: 'src/x.ts' };
    seedPlan([
      {
        kind: 'files',
        changes: [change],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
      {
        kind: 'files',
        changes: [change],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x again',
      },
    ]);
    freezeAndExecute();
    const result = materializeWorkerProposal(
      app,
      { runId: 1, releaseId: 1, stepId: 'resume-step-1-1-0' },
      { actor: 'test' },
    );
    expect(result.run.state).toBe('reviewing');
    const paths = app
      .statement<{ kind: string; rel_path: string }>(
        `SELECT o.kind AS kind, p.rel_path AS rel_path FROM proposal_operations po
         JOIN operations o ON o.id = po.operation_id
         JOIN operation_paths p ON p.operation_id = o.id
         WHERE po.proposal_id = ?`,
      )
      .all(result.proposal.id);
    expect(paths).toEqual([{ kind: 'file_create', rel_path: 'src/x.ts' }]);
  });

  it('submits a persisted plan-derived analysis for write-free plans', () => {
    seedPlan([
      {
        kind: 'read',
        changes: [],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: 'inspect',
        reason: 'read',
      },
    ]);
    freezeAndExecute();
    const result = materializeWorkerProposal(
      app,
      { runId: 1, releaseId: 1, stepId: 'resume-step-1-1-0' },
      { actor: 'test' },
    );
    expect(JSON.parse(result.proposal.analysisResult ?? 'null')).toMatchObject({
      source: 'approved-plan',
      planRevision: 1,
    });
    const ops = app
      .statement<{ n: number }>(
        'SELECT COUNT(*) AS n FROM proposal_operations WHERE proposal_id = ?',
      )
      .get(result.proposal.id);
    expect(ops!.n).toBe(0);
  });

  it('fails closed when no frozen revision exists', () => {
    seedPlan([
      {
        kind: 'read',
        changes: [],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'read',
      },
    ]);
    app.statement("UPDATE runs SET state = 'executing' WHERE id = 1").run();
    expect(() =>
      materializeWorkerProposal(app, { runId: 1, releaseId: 1, stepId: 's' }, { actor: 'test' }),
    ).toThrow(/no approved \(frozen\) plan revision/);
  });
});
