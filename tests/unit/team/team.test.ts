/**
 * M1-4 team execution: plan validation, checkpoint gating,
 * reservation contention, launch-claim idempotence, cancellation
 * and capability gating — against the real SQLite store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type AppDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  FakeCheckpointComposer,
} from '../../../src/server/team/checkpoint.js';
import { checkApproval, graphDigest, validatePlan, type ApprovalGrant, type PlanRevision, type TaskSpec } from '../../../src/server/team/plan.js';
import { schedulerTick, cancelTeam, type SchedulerDeps } from '../../../src/server/team/scheduler.js';
import { acquireTeamHold, createTeamAttempt, listChildren } from '../../../src/server/team/store.js';

const ROOT = '/proj';

function task(partial: Partial<TaskSpec> & Pick<TaskSpec, 'id'>): TaskSpec {
  return {
    role: 'writer', mode: 'writer', operations: ['file.write'], paths: ['src/a.ts'],
    resources: [], dependencies: [], ...partial,
  };
}

function plan(tasks: TaskSpec[]): PlanRevision {
  return {
    projectId: 1, teamAttemptId: 'attempt-1', revision: 1, tasks,
    verificationSteps: ['run tests'], sharedResources: [], policyRefs: ['policy-1'],
  };
}

function grantFor(p: PlanRevision): ApprovalGrant {
  return {
    approvalId: 'appr-1', revision: p.revision, graphDigest: graphDigest(p),
    grantedOperations: ['file.write', 'file.read'], grantedPaths: ['src'], authority: 'user',
  };
}

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app.statement("INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', ?, 0, '2026-06-01T12:00:00.000Z')").run(ROOT);
});

async function setup(p: PlanRevision) {
  const team = createTeamAttempt(app, p, graphDigest(p));
  const starts: string[] = [];
  const deps: SchedulerDeps = {
    projectRoot: ROOT, grant: grantFor(p), composer: new FakeCheckpointComposer(),
    writerCapabilitiesSupported: true,
    startChild: vi.fn(async (t: TaskSpec) => { starts.push(t.id); return `cand-${t.id}`; }),
    now: () => new Date('2026-06-01T12:00:00.000Z'),
  };
  return { team, deps, starts };
}

const stateOf = (teamId: number, taskId: string) =>
  listChildren(app, teamId).find((c) => c.taskId === taskId)!.state;

describe('plan validation (M1-4.1)', () => {
  it('rejects duplicate ids, unknown dependencies and cycles', () => {
    expect(() => validatePlan(plan([task({ id: 'a' }), task({ id: 'a' })]), ROOT)).toThrow(/duplicate/);
    expect(() => validatePlan(plan([task({ id: 'a', dependencies: ['ghost'] })]), ROOT)).toThrow(/unknown/);
    expect(() => validatePlan(plan([
      task({ id: 'a', dependencies: ['b'] }), task({ id: 'b', dependencies: ['a'] }),
    ]), ROOT)).toThrow(/cycle/);
  });

  it('rejects scope escape and shell access for non-writers', () => {
    expect(() => validatePlan(plan([task({ id: 'a', paths: ['../escape.ts'] })]), ROOT)).toThrow(/scope/);
    expect(() => validatePlan(plan([task({ id: 'c', role: 'coordinator', mode: 'read-only', operations: ['shell.exec'] })]), ROOT))
      .toThrow(/shell/);
  });

  it('binds approval to revision and digest', () => {
    const p = plan([task({ id: 'a' })]);
    const g = grantFor(p);
    expect(() => checkApproval(p, g)).not.toThrow();
    expect(() => checkApproval({ ...p, revision: 2 }, g)).toThrow(/revision/);
    expect(() => checkApproval(plan([task({ id: 'a', paths: ['src/b.ts'] })]), g)).toThrow(/digest/);
  });
});

describe('scheduler (M1-4.1, M1-4.2)', () => {
  it('runs two disjoint writers concurrently and waits on overlap', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
      task({ id: 'c', paths: ['src/a.ts'] }),
    ]);
    const { team, deps, starts } = await setup(p);
    await schedulerTick(app, p, team.id, deps);
    expect(starts.sort()).toEqual(['a', 'b']);
    expect(stateOf(team.id, 'c')).toBe('waiting_for_resource');
  });

  it('waits on a shared verification resource', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'], resources: ['test-runner'] }),
      task({ id: 'b', paths: ['src/b.ts'], resources: ['test-runner'] }),
    ]);
    const { team, deps, starts } = await setup(p);
    await schedulerTick(app, p, team.id, deps);
    expect(starts).toEqual(['a']);
    expect(stateOf(team.id, 'b')).toBe('waiting_for_resource');
  });

  it('starts a dependent only after a checkpoint includes its predecessors', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'], dependencies: ['a'] }),
    ]);
    const { team, deps } = await setup(p);
    await schedulerTick(app, p, team.id, deps);
    expect(stateOf(team.id, 'b')).toBe('candidate_ready');
    const b = listChildren(app, team.id).find((c) => c.taskId === 'b')!;
    expect(b.checkpointRevision).toBeTruthy();
  });

  it('waits when the checkpoint blocks', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'], dependencies: ['a'] }),
    ]);
    const { team, deps } = await setup(p);
    let blockedOnce = true;
    deps.composer = {
      compose: () => blockedOnce
        ? (blockedOnce = false, { status: 'blocked' as const, reason: 'compose unavailable' })
        : new FakeCheckpointComposer().compose({ teamId: team.id, eligibleCandidateIds: ['cand-a'] }),
    };
    await schedulerTick(app, p, team.id, deps);
    expect(stateOf(team.id, 'b')).toBe('waiting_for_dependency');
    await schedulerTick(app, p, team.id, deps);
    expect(stateOf(team.id, 'b')).toBe('candidate_ready');
  });

  it('rejects an independent M0 reservation at hold acquisition', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(p);
    app.statement(
      `INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (99, 1, 'm0 card', 'open', '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    ).run();
    app.statement(
      `INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (99, 99, 1, 'm0 run', '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    ).run();
    app.statement(
      `INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at) VALUES (1, 99, ?, 'held', ?)`,
    ).run(ROOT, '2026-06-01T12:00:00.000Z');
    await expect(schedulerTick(app, p, team.id, deps)).rejects.toThrow(/M0 reservation/);
  });

  it('does not double-start on a second tick (durable launch claim)', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(p);
    await schedulerTick(app, p, team.id, deps);
    await schedulerTick(app, p, team.id, deps);
    expect(deps.startChild).toHaveBeenCalledTimes(1);
    expect(listChildren(app, team.id)[0]!.operationId).toBeTruthy();
  });

  it('leaves writers queued when capability evidence is missing (M1-4.4)', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'r', role: 'reviewer', mode: 'read-only', operations: ['file.read'], paths: ['src/r.md'] }),
    ]);
    const { team, deps, starts } = await setup(p);
    deps.writerCapabilitiesSupported = false;
    await schedulerTick(app, p, team.id, deps);
    expect(starts).toEqual(['r']);
    expect(stateOf(team.id, 'a')).toBe('queued');
  });

  it('acquires the project hold once, idempotently', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team } = await setup(p);
    acquireTeamHold(app, 1, team.id);
    acquireTeamHold(app, 1, team.id);
    const rows = app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all();
    expect(rows).toHaveLength(1);
  });
});

describe('cancellation (M1-4.3)', () => {
  it('pauses unknown-ownership children and keeps claims', async () => {
    const p = plan([task({ id: 'a', paths: ['src/a.ts'] })]);
    const { team, deps } = await setup(p);
    deps.startChild = vi.fn(async () => { throw new Error('boom'); });
    await schedulerTick(app, p, team.id, deps);
    expect(stateOf(team.id, 'a')).toBe('failed');
    // Simulate a running child with unknown ownership at cancel time.
    app.statement("UPDATE team_children SET state = 'running' WHERE team_id = ?").run(team.id);
    app.statement(
      `INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (?, 1, ?, 'path', 'held', ?)`,
    ).run(team.id, '/proj/src/a.ts', '2026-06-01T12:00:00.000Z');
    const trace = cancelTeam(app, team.id, { ownershipUnknown: () => true });
    expect(stateOf(team.id, 'a')).toBe('reconciliation_required');
    expect(trace[0]!.to).toBe('reconciliation_required');
    const held = app.statement("SELECT * FROM team_path_claims WHERE state = 'held'").all();
    expect(held).toHaveLength(1);
  });
});
