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
      {
        runId: 1,
        releaseId: 1,
        stepId: 'resume-step-1-1-0',
        workerOutput: { changes: [{ operation: 'create', path: 'src/x.ts' }] },
      },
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
      {
        runId: 1,
        releaseId: 1,
        stepId: 'resume-step-1-1-0',
        workerOutput: { analysis: 'Inspected src/index.ts.' },
      },
      { actor: 'test' },
    );
    expect(JSON.parse(result.proposal.analysisResult ?? 'null')).toMatchObject({
      source: 'worker-output',
      planRevision: 1,
    });
    const ops = app
      .statement<{ n: number }>(
        'SELECT COUNT(*) AS n FROM proposal_operations WHERE proposal_id = ?',
      )
      .get(result.proposal.id);
    expect(ops!.n).toBe(0); // only the frozen fallback intent; refusal wrote nothing
  });

  it('records both source and destination paths for a move', () => {
    seedPlan([
      {
        kind: 'files',
        changes: [{ operation: 'move', path: 'src/a.ts', destination: 'src/b.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'move',
      },
    ]);
    freezeAndExecute();
    const result = materializeWorkerProposal(
      app,
      {
        runId: 1,
        releaseId: 1,
        stepId: 'resume-step-1-1-0',
        workerOutput: {
          changes: [{ operation: 'move', path: 'src/a.ts', destination: 'src/b.ts' }],
        },
      },
      { actor: 'test' },
    );
    const paths = app
      .statement<{ rel_path: string }>(
        `SELECT p.rel_path AS rel_path FROM proposal_operations po
         JOIN operations o ON o.id = po.operation_id
         JOIN operation_paths p ON p.operation_id = o.id
         WHERE po.proposal_id = ? ORDER BY p.rel_path`,
      )
      .all(result.proposal.id);
    // assembleProposal emits one proposal_operations entry per recorded path.
    expect([...new Set(paths.map((r) => r.rel_path))].sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('uses frozen changes when worker output is omitted, refuses out-of-plan changes', () => {
    seedPlan([
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
    ]);
    freezeAndExecute();
    const fallback = materializeWorkerProposal(
      app,
      { runId: 1, releaseId: 1, stepId: 's' },
      { actor: 'test' },
    );
    expect(fallback.run.state).toBe('reviewing');
    expect(() =>
      materializeWorkerProposal(
        app,
        {
          runId: 1,
          releaseId: 1,
          stepId: 's',
          workerOutput: { changes: [{ operation: 'create', path: 'src/evil.ts' }] },
        },
        { actor: 'test' },
      ),
    ).toThrow(/not in the frozen plan revision/);
    const ops = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
    expect(ops!.n).toBe(1); // only the frozen fallback intent; refusal wrote nothing
  });

  it('refuses conflicting moves to the same destination', () => {
    const move = (from: string) => ({
      kind: 'files',
      changes: [{ operation: 'move', path: from, destination: 'src/b.ts' }],
      dependencies: [],
      checkResources: [],
      checkFiles: [],
      checks: '',
      reason: 'move',
    });
    seedPlan([move('src/a.ts'), move('src/c.ts')]);
    freezeAndExecute();
    expect(() =>
      materializeWorkerProposal(
        app,
        {
          runId: 1,
          releaseId: 1,
          stepId: 's',
          workerOutput: {
            changes: [
              { operation: 'move', path: 'src/a.ts', destination: 'src/b.ts' },
              { operation: 'move', path: 'src/c.ts', destination: 'src/b.ts' },
            ],
          },
        },
        { actor: 'test' },
      ),
    ).toThrow(/conflicting worker output target/);
  });

  it('does not reuse an intent authorized by a foreign step', () => {
    seedPlan([
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
    ]);
    freezeAndExecute();
    const first = materializeWorkerProposal(
      app,
      {
        runId: 1,
        releaseId: 1,
        stepId: 'resume-step-1-1-0',
        workerOutput: { changes: [{ operation: 'create', path: 'src/x.ts' }] },
      },
      { actor: 'test' },
    );
    expect(first.run.state).toBe('reviewing');
    // A second materialization under a different stepId must not
    // reuse the first step's intent as its own authorization.
    app.statement("UPDATE runs SET state = 'executing' WHERE id = 1").run();
    const second = materializeWorkerProposal(
      app,
      {
        runId: 1,
        releaseId: 1,
        stepId: 'resume-step-1-1-1',
        workerOutput: { changes: [{ operation: 'create', path: 'src/x.ts' }] },
      },
      { actor: 'test' },
    );
    expect(second.run.state).toBe('reviewing');
    const ops = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
    expect(ops!.n).toBe(2);
  });

  it('refuses a write-free plan without an explicit analysis', () => {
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
    expect(() =>
      materializeWorkerProposal(
        app,
        { runId: 1, releaseId: 1, stepId: 's', workerOutput: {} },
        { actor: 'test' },
      ),
    ).toThrow(/missing an analysis result/);
  });

  it('deduplicates repeated supplied changes and repeated frozen fallback entries', () => {
    const change: { operation: 'create'; path: string } = { operation: 'create', path: 'src/x.ts' };
    const step = {
      kind: 'files',
      changes: [change, change],
      dependencies: [],
      checkResources: [],
      checkFiles: [],
      checks: '',
      reason: 'x',
    };
    seedPlan([step, step]);
    freezeAndExecute();
    // Repeated supplied list (reordered keys on one entry).
    const supplied = materializeWorkerProposal(
      app,
      {
        runId: 1,
        releaseId: 1,
        stepId: 's',
        workerOutput: {
          changes: [change, { path: 'src/x.ts', operation: 'create' as const }],
        },
      },
      { actor: 'test' },
    );
    expect(supplied.run.state).toBe('reviewing');
    const ops = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
    expect(ops!.n).toBe(1);
    // Frozen fallback with duplicated entries also records one intent.
    app.statement("UPDATE runs SET state = 'executing' WHERE id = 1").run();
    const fallback = materializeWorkerProposal(
      app,
      { runId: 1, releaseId: 1, stepId: 's2' },
      { actor: 'test' },
    );
    expect(fallback.run.state).toBe('reviewing');
    const total = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
    expect(total!.n).toBe(2);
  });

  it('refuses a conflict after a valid change with zero leftover rows', () => {
    const move = (from: string) => ({
      kind: 'files',
      changes: [{ operation: 'move', path: from, destination: 'src/b.ts' }],
      dependencies: [],
      checkResources: [],
      checkFiles: [],
      checks: '',
      reason: 'move',
    });
    seedPlan([
      move('src/a.ts'),
      move('src/c.ts'),
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/ok.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'ok',
      },
    ]);
    freezeAndExecute();
    expect(() =>
      materializeWorkerProposal(
        app,
        {
          runId: 1,
          releaseId: 1,
          stepId: 's',
          workerOutput: {
            changes: [
              { operation: 'create', path: 'src/ok.ts' },
              { operation: 'move', path: 'src/a.ts', destination: 'src/b.ts' },
              { operation: 'move', path: 'src/c.ts', destination: 'src/b.ts' },
            ],
          },
        },
        { actor: 'test' },
      ),
    ).toThrow(/conflicting worker output target/);
    const ops = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
    expect(ops!.n).toBe(0);
  });

  it('refuses malformed worker output changes', () => {
    seedPlan([
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
    ]);
    freezeAndExecute();
    expect(() =>
      materializeWorkerProposal(
        app,
        {
          runId: 1,
          releaseId: 1,
          stepId: 's',
          workerOutput: { changes: [{ path: 'src/x.ts' } as never] },
        },
        { actor: 'test' },
      ),
    ).toThrow(/worker output change/);
    const ops = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM operations').get();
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
