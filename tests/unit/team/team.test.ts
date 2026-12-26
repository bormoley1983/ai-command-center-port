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
  type CheckpointComposer,
} from '../../../src/server/team/checkpoint.js';
import {
  graphDigest,
  validatePlan,
  type PlanRevision,
  type TaskSpec,
} from '../../../src/server/team/plan.js';
import { schedulerTick, cancelTeam } from '../../../src/server/team/scheduler.js';
import {
  acquireTeamHold,
  createTeamAttempt,
  listChildren,
  releaseTeamHold,
} from '../../../src/server/team/store.js';
import { acquireReservation } from '../../../src/server/workspace/reservations.js';

const ROOT = '/proj';

function task(partial: Partial<TaskSpec> & Pick<TaskSpec, 'id'>): TaskSpec {
  return {
    role: 'writer',
    mode: 'writer',
    operations: ['file.write'],
    paths: ['src/a.ts'],
    resources: [],
    dependencies: [],
    ...partial,
  };
}

function plan(tasks: TaskSpec[]): PlanRevision {
  return {
    projectId: 1,
    teamAttemptId: 'attempt-1',
    revision: 1,
    tasks,
    verificationSteps: ['run tests'],
    sharedResources: [],
    policyRefs: ['policy-1'],
  };
}

function binding(p: PlanRevision) {
  return {
    approvalId: 'appr-1',
    revision: p.revision,
    graphDigest: graphDigest(p),
    authority: 'user',
    grantedOperations: ['file.write', 'file.read'],
    grantedPaths: ['src'],
  };
}

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app
    .statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', ?, 0, '2026-06-01T12:00:00.000Z')",
    )
    .run(ROOT);
  app
    .statement(
      `INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (99, 1, 'm0 card', 'open', '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    )
    .run();
  app
    .statement(
      `INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (99, 99, 1, 'm0 run', '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    )
    .run();
});

const stateOf = (teamId: number, taskId: string) =>
  listChildren(app, teamId).find((c) => c.taskId === taskId)!;

/** Deferred startChild: records starts and lets the test settle them. */
function deferredStarts() {
  const starts: string[] = [];
  const pending = new Map<string, { resolve: (v: string) => void; reject: (e: Error) => void }>();
  const startChild = vi.fn((t: TaskSpec, child: { operationId: string | null }) => {
    starts.push(t.id);
    expect(child.operationId).toBeTruthy(); // committed launch record
    return new Promise<string>((resolve, reject) => pending.set(t.id, { resolve, reject }));
  });
  const settle = async (id: string) => {
    pending.get(id)!.resolve(`cand-${id}`);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { starts, pending, startChild, settle };
}

async function setup(p: PlanRevision, startChild?: (t: TaskSpec, c: never) => Promise<string>) {
  const team = createTeamAttempt(app, p, binding(p), ROOT);
  const deps = {
    projectRoot: ROOT,
    grant: binding(p),
    composer: new FakeCheckpointComposer(),
    writerCapabilitiesSupported: true,
    startChild: startChild as never,
    now: () => new Date('2026-06-01T12:00:00.000Z'),
  };
  return { team, deps };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

describe('plan validation (M1-4.1)', () => {
  it('rejects duplicate ids, unknown dependencies and cycles', () => {
    expect(() => validatePlan(plan([task({ id: 'a' }), task({ id: 'a' })]), ROOT)).toThrow(
      /duplicate/,
    );
    expect(() => validatePlan(plan([task({ id: 'a', dependencies: ['ghost'] })]), ROOT)).toThrow(
      /unknown/,
    );
    expect(() =>
      validatePlan(
        plan([task({ id: 'a', dependencies: ['b'] }), task({ id: 'b', dependencies: ['a'] })]),
        ROOT,
      ),
    ).toThrow(/cycle/);
  });

  it('rejects scope escape and shell access for non-writers', () => {
    expect(() => validatePlan(plan([task({ id: 'a', paths: ['../escape.ts'] })]), ROOT)).toThrow(
      /scope/,
    );
    expect(() =>
      validatePlan(
        plan([
          task({ id: 'c', role: 'coordinator', mode: 'read-only', operations: ['shell.exec'] }),
        ]),
        ROOT,
      ),
    ).toThrow(/shell/);
  });

  it('rejects a stale approval (wrong revision/digest) before launch', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(
      p,
      vi.fn(async () => 'cand-a'),
    );
    deps.grant.revision = 99;
    await expect(schedulerTick(app, p, team.id, deps)).rejects.toThrow(/revision/);
    deps.grant.revision = 1;
    deps.grant.graphDigest = 'bogus';
    await expect(schedulerTick(app, p, team.id, deps)).rejects.toThrow(/digest/);
    expect(deps.startChild).not.toHaveBeenCalled();
  });

  it('rejects a grant that does not match the stored approval binding', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(
      p,
      vi.fn(async () => 'cand-a'),
    );
    deps.grant.approvalId = 'someone-else';
    await expect(schedulerTick(app, p, team.id, deps)).rejects.toThrow(/stored approval binding/);
  });
});

describe('scheduler (M1-4.1, M1-4.2)', () => {
  it('starts two disjoint writers in flight before either settles', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts.sort()).toEqual(['a', 'b']);
    expect(stateOf(team.id, 'a').state).toBe('starting');
    expect(stateOf(team.id, 'b').state).toBe('starting');
    await d.settle('a');
    await d.settle('b');
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('candidate_ready');
    expect(stateOf(team.id, 'b').state).toBe('candidate_ready');
  });

  it('concurrent ticks do not duplicate a start', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await Promise.all([schedulerTick(app, p, team.id, deps), schedulerTick(app, p, team.id, deps)]);
    await d.settle('a');
    await d.settle('b');
    await flush();
    expect(d.starts.sort()).toEqual(['a', 'b']);
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toHaveLength(2);
  });

  it('waits on overlap and on a shared resource, then unblocks after handoff', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'], resources: ['test-runner'] }),
      task({ id: 'b', paths: ['src/a.ts'] }),
      task({ id: 'c', paths: ['src/c.ts'], resources: ['test-runner'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toEqual(['a']);
    expect(stateOf(team.id, 'b').state).toBe('waiting_for_resource');
    expect(stateOf(team.id, 'c').state).toBe('waiting_for_resource');
    await d.settle('a');
    await flush();
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts.sort()).toEqual(['a', 'b', 'c']);
  });

  it('starts a dependent only after a checkpoint including its predecessors, recording the revision', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'], dependencies: ['a'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await schedulerTick(app, p, team.id, deps);
    expect(stateOf(team.id, 'b').state).toBe('waiting_for_dependency');
    await d.settle('a');
    await flush();
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toContain('b');
    expect(stateOf(team.id, 'b').checkpointRevision).toMatch(/^ckpt-/);
  });

  it('waits when the checkpoint blocks or belongs to another team', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'], dependencies: ['a'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await schedulerTick(app, p, team.id, deps);
    await d.settle('a');
    await flush();
    deps.composer = {
      compose: () => ({ status: 'blocked', reason: 'unavailable' }),
    } as unknown as CheckpointComposer;
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toEqual(['a']);
    deps.composer = {
      compose: (input: { teamId: number }) => ({
        revision: 'ckpt-foreign',
        teamId: input.teamId + 999,
        includes: ['cand-a'],
        immutable: true,
      }),
    } as unknown as CheckpointComposer;
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toEqual(['a']);
    deps.composer = new FakeCheckpointComposer();
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toContain('b');
  });

  it('rejects an independent M0 reservation at hold acquisition', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(
      p,
      vi.fn(async () => 'cand-a'),
    );
    acquireReservation(app, { projectId: 1, runId: 99 });
    // The M0 reservation blocks the claim inside the transaction:
    // the tick must not launch and must not take a team hold.
    await expect(schedulerTick(app, p, team.id, deps)).resolves.toBeUndefined();
    expect(deps.startChild).not.toHaveBeenCalled();
    expect(stateOf(team.id, 'a').state).toBe('waiting_for_resource');
  });

  it('blocks a separate M0 writer while the team holds the project, and re-acquisition works after release', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team } = await setup(
      p,
      vi.fn(async () => 'cand-a'),
    );
    acquireTeamHold(app, 1, team.id);
    expect(() => acquireReservation(app, { projectId: 1, runId: 99 })).toThrow();
    expect(releaseTeamHold(app, 1, team.id)).toBe(true);
    acquireTeamHold(app, 1, team.id);
    acquireTeamHold(app, 1, team.id);
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(1);
  });

  it('leaves writers queued when capability evidence is missing (M1-4.4)', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({
        id: 'r',
        role: 'reviewer',
        mode: 'read-only',
        operations: ['file.read'],
        paths: ['src/r.md'],
      }),
    ]);
    const { team, deps } = await setup(
      p,
      vi.fn(async () => 'cand-x'),
    );
    deps.writerCapabilitiesSupported = false;
    await schedulerTick(app, p, team.id, deps);
    expect(deps.startChild).toHaveBeenCalledTimes(1);
    expect(stateOf(team.id, 'a').state).toBe('queued');
  });

  it('retains claims on an uncertain rejected launch and blocks the overlap', async () => {
    const p = plan([task({ id: 'a' }), task({ id: 'b', paths: ['src/a.ts'] })]);
    const startChild = vi
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error('boom');
      })
      .mockResolvedValue('cand-b');
    const { team, deps } = await setup(p, startChild as never);
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('reconciliation_required');
    expect(
      app.statement("SELECT COUNT(*) AS n FROM team_path_claims WHERE state = 'held'").get(),
    ).toEqual({ n: 1 });
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'b').state).toBe('waiting_for_resource');
  });

  it('marks a confirmed prelaunch failure failed and releases its claims', async () => {
    const p = plan([task({ id: 'a' }), task({ id: 'b', paths: ['src/a.ts'] })]);
    const startChild = vi
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error('boom');
      })
      .mockResolvedValue('cand-b');
    const { team, deps } = await setup(p, startChild as never);
    (deps as { onLaunchError?: () => 'confirmed_prelaunch' }).onLaunchError = () =>
      'confirmed_prelaunch';
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('failed');
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'b').state).toBe('candidate_ready');
  });
});

describe('cancellation (M1-4.3)', () => {
  it('fences in-flight completions and stops queued work after cancel', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    await schedulerTick(app, p, team.id, deps);
    const trace = cancelTeam(app, team.id);
    expect(stateOf(team.id, 'a').state).toBe('reconciliation_required');
    expect(stateOf(team.id, 'b').state).toBe('reconciliation_required');
    expect(trace).toHaveLength(2);
    // Late completion must be fenced: no state change, no restart.
    await d.settle('a');
    await d.settle('b');
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('reconciliation_required');
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toHaveLength(2);
    expect(app.statement("SELECT * FROM team_path_claims WHERE state = 'held'").all()).toHaveLength(
      2,
    );
  });

  it('restart after completion does not duplicate a start', async () => {
    const p = plan([task({ id: 'a' })]);
    const { team, deps } = await setup(
      p,
      vi.fn(async () => 'cand-a'),
    );
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('candidate_ready');
    await schedulerTick(app, p, team.id, deps);
    expect(deps.startChild).toHaveBeenCalledTimes(1);
  });
});

describe('live writer cap', () => {
  it('caps live writers at two and starts the third after a settle (no deps.now)', async () => {
    const p = plan([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
      task({ id: 'c', paths: ['src/c.ts'] }),
    ]);
    const d = deferredStarts();
    const { team, deps } = await setup(p, d.startChild as never);
    delete (deps as { now?: unknown }).now;
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts.sort()).toEqual(['a', 'b']);
    expect(stateOf(team.id, 'c').state).toBe('queued');
    await d.settle('a');
    await flush();
    await schedulerTick(app, p, team.id, deps);
    expect(d.starts).toContain('c');
  });
});
