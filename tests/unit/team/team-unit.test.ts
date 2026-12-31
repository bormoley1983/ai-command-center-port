import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { FakeCheckpointComposer, validateCheckpoint } from '../../../src/server/team/checkpoint.js';
import {
  checkApproval,
  graphDigest,
  pathOverlaps,
  validatePlan,
  type PlanRevision,
  type TaskSpec,
} from '../../../src/server/team/plan.js';
import { acquireReservation } from '../../../src/server/workspace/reservations.js';
import {
  acquireTeamHold,
  cancelTeam,
  createTeamAttempt,
  getTeamAttempt,
  listChildren,
  releaseChildClaims,
  releaseTeamHold,
  setChildState,
} from '../../../src/server/team/store.js';
import { schedulerTick, type SchedulerDeps } from '../../../src/server/team/scheduler.js';
import {
  teamExecutionMigration,
  teamExecutionMigrationV47OriginalSql,
  teamExecutionUpgrade2Migration,
} from '../../../src/server/db/migrations-team-execution.js';
import { vi } from 'vitest';

const stateOf = (teamId: number, taskId: string) =>
  listChildren(appRef, teamId).find((c) => c.taskId === taskId)!;
let appRef: AppDatabase;
const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};
function deferredStarts() {
  const starts: string[] = [];
  const pending = new Map<string, { resolve: (v: string) => void }>();
  const startChild = vi.fn((task: TaskSpec) => {
    starts.push(task.id);
    return new Promise<string>((resolve) => pending.set(task.id, { resolve }));
  });
  const settle = async (id: string) => {
    pending.get(id)!.resolve(`cand-${id}`);
    await flush();
  };
  return { starts, pending, startChild, settle };
}
import { claimChildSlot } from '../../../src/server/team/store.js';

const ROOT = '/proj';
const task = (partial: Partial<TaskSpec> & Pick<TaskSpec, 'id'>): TaskSpec => ({
  role: 'writer',
  mode: 'writer',
  operations: ['file.write'],
  paths: ['src/a.ts'],
  resources: [],
  dependencies: [],
  ...partial,
});
const plan = (tasks: TaskSpec[]): PlanRevision => ({
  projectId: 1,
  teamAttemptId: 't',
  revision: 1,
  tasks,
  verificationSteps: [],
  sharedResources: [],
  policyRefs: [],
});

describe('plan branches', () => {
  it('rejects empty ids, writer-mode non-writers and read-only writers with shell', () => {
    expect(() => validatePlan(plan([task({ id: '' })]), ROOT)).toThrow(/non-empty/);
    expect(() =>
      validatePlan(plan([task({ id: 'r', role: 'reviewer', mode: 'writer' })]), ROOT),
    ).toThrow(/read-only/);
    expect(() =>
      validatePlan(
        plan([
          task({ id: 'w', role: 'coordinator', mode: 'read-only', operations: ['shell.exec'] }),
        ]),
        ROOT,
      ),
    ).toThrow(/shell/);
  });
  it('pathOverlaps respects component boundaries', () => {
    expect(pathOverlaps('/a/b', '/a/bc')).toBe(false);
    expect(pathOverlaps('/a/b', '/a/b/c')).toBe(true);
    expect(pathOverlaps('/a/b', '/a/b')).toBe(true);
  });
  it('checkApproval binds revision and digest', () => {
    const p = plan([task({ id: 'a' })]);
    const grant = {
      approvalId: 'x',
      revision: 1,
      graphDigest: graphDigest(p),
      authority: 'user',
      grantedOperations: [],
      grantedPaths: [],
    };
    expect(() => checkApproval(p, grant)).not.toThrow();
    expect(() => checkApproval({ ...p, revision: 2 }, grant)).toThrow(/revision/);
    expect(() => checkApproval(plan([task({ id: 'a', paths: ['src/z.ts'] })]), grant)).toThrow(
      /digest/,
    );
  });
});

describe('checkpoint validation', () => {
  it('rejects blocked, non-immutable and incomplete checkpoints', () => {
    const input = { teamId: 7, eligibleCandidateIds: ['c1', 'c2'] };
    expect(validateCheckpoint({ status: 'blocked', reason: 'x' }, input, ['c1'])).toBe(false);
    expect(
      validateCheckpoint({ revision: 'r', teamId: 7, includes: ['c1'], immutable: true }, input, [
        'c1',
        'c2',
      ]),
    ).toBe(false);
    const ok = new FakeCheckpointComposer().compose(input);
    expect(validateCheckpoint(ok, input, ['c1', 'c2'])).toBe(true);
    expect(validateCheckpoint(ok, { teamId: 8, eligibleCandidateIds: ['c1'] }, ['c1'])).toBe(false);
    const dup = new FakeCheckpointComposer().compose({
      teamId: 7,
      eligibleCandidateIds: ['c1', 'c1', 'c2'],
    });
    expect((dup as { includes: string[] }).includes).toEqual(['c1', 'c2']);
    expect(new FakeCheckpointComposer().compose(input)).toEqual(ok); // deterministic
  });
});

describe('store branches', () => {
  it('acquireTeamHold is idempotent for the owner and rejects another team', () => {
    const p = plan([task({ id: 'a' })]);
    const t1 = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    const p2 = plan([task({ id: 'b' })]);
    const t2 = createTeamAttempt(
      app,
      p2,
      {
        approvalId: 'y',
        revision: 1,
        graphDigest: graphDigest(p2),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    acquireTeamHold(app, 1, t1.id);
    acquireTeamHold(app, 1, t1.id);
    expect(() => acquireTeamHold(app, 1, t2.id)).toThrow(/already held by team/);
    expect(releaseTeamHold(app, 1, t2.id)).toBe(false);
  });
  it('cancelTeam leaves terminal children untouched', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    setChildState(app, listChildren(app, team.id)[0]!.id, 'candidate_ready', {
      candidateId: 'cand-a',
    });
    expect(cancelTeam(app, team.id)).toEqual([]);
    expect(listChildren(app, team.id)[0]!.state).toBe('candidate_ready');
  });
  it('schedulerTick rejects an unknown project and a mismatched registered root', async () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    const deps = {
      projectRoot: ROOT,
      grant: {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      composer: new FakeCheckpointComposer(),
      writerCapabilitiesSupported: true,
      startChild: async () => 'cand-a',
    };
    const p42 = { ...p, projectId: 42 };
    await expect(
      schedulerTick(app, p42, team.id, {
        ...deps,
        grant: { ...deps.grant, graphDigest: graphDigest(p42) },
      }),
    ).rejects.toThrow(/stored approval binding/);
    const team42 = createTeamAttempt(
      app,
      p42,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p42),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    await expect(
      schedulerTick(app, p42, team42.id, {
        ...deps,
        grant: { ...deps.grant, graphDigest: graphDigest(p42) },
      }),
    ).rejects.toThrow(/project 42 not found/);
    await expect(
      schedulerTick(app, p, team.id, { ...deps, projectRoot: '/other' }),
    ).rejects.toThrow(/registered project identity/);
    await expect(schedulerTick(app, p, 9999, deps)).rejects.toThrow(/team attempt 9999 not found/);
  });
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app
      .statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
      )
      .run();
  });
  it('createTeamAttempt rejects a binding mismatch and getTeamAttempt misses cleanly', () => {
    const p = plan([task({ id: 'a' })]);
    expect(() =>
      createTeamAttempt(
        app,
        p,
        {
          approvalId: 'x',
          revision: 2,
          graphDigest: graphDigest(p),
          authority: 'user',
          grantedOperations: ['file.write', 'file.read'],
          grantedPaths: ['src'],
        },
        ROOT,
      ),
    ).toThrow(/approval binding/);
    expect(getTeamAttempt(app, 999)).toBeUndefined();
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    expect(team.status).toBe('active');
    expect(team.generation).toBe(1);
    expect(listChildren(app, team.id)).toHaveLength(1);
  });
  it('setChildState supports checkpoint/candidate extras and releaseChildClaims is safe', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    const child = listChildren(app, team.id)[0]!;
    setChildState(app, child.id, 'candidate_ready', {
      candidateId: 'cand-a',
      checkpointRevision: 'ckpt-1',
    });
    expect(listChildren(app, team.id)[0]!.candidateId).toBe('cand-a');
    expect(() => releaseChildClaims(app, child.id)).not.toThrow();
  });
});

describe('scheduler/store remaining branches', () => {
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app
      .statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
      )
      .run();
  });
  it('tick on a cancelled team returns silently and claim on a starting child is ineligible', async () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    const deps = {
      projectRoot: ROOT,
      grant: {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      composer: new FakeCheckpointComposer(),
      writerCapabilitiesSupported: true,
      startChild: async () => 'cand-a',
    };
    setChildState(app, listChildren(app, team.id)[0]!.id, 'starting');
    expect(
      claimChildSlot(
        app,
        team.id,
        'a',
        { paths: ['src/a.ts'], resources: [], isWriter: true },
        { projectRoot: ROOT },
      ),
    ).toEqual({ claimed: false, reason: 'ineligible' });
    cancelTeam(app, team.id);
    await expect(schedulerTick(app, p, team.id, deps)).resolves.toBeUndefined();
  });
  it('cancelTeam cancels a ready child and releases the idle project hold', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    acquireTeamHold(app, 1, team.id);
    setChildState(app, listChildren(app, team.id)[0]!.id, 'ready');
    const trace = cancelTeam(app, team.id);
    expect(trace).toEqual([{ childId: 1, taskId: 'a', from: 'ready', to: 'cancelled' }]);
    expect(listChildren(app, team.id)[0]!.state).toBe('cancelled');
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(0);
  });
  it('cancelTeam reconciles a running child and bumps the generation', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    setChildState(app, listChildren(app, team.id)[0]!.id, 'running');
    const trace = cancelTeam(app, team.id);
    expect(trace).toEqual([
      { childId: 1, taskId: 'a', from: 'running', to: 'reconciliation_required' },
    ]);
    expect(getTeamAttempt(app, team.id)!.generation).toBe(2);
    expect(getTeamAttempt(app, team.id)!.status).toBe('cancelled');
  });
});

describe('attempt-3 regressions', () => {
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    appRef = app;
    runMigrations(app, allMigrations);
    app
      .statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
      )
      .run();
  });
  const mk = (tasks: TaskSpec[]) => {
    const p = plan(tasks);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    return { p, team };
  };
  const tickDeps = (p: PlanRevision, over: Partial<SchedulerDeps> = {}): SchedulerDeps => ({
    projectRoot: ROOT,
    grant: {
      approvalId: 'x',
      revision: 1,
      graphDigest: graphDigest(p),
      authority: 'user',
      grantedOperations: ['file.write', 'file.read'],
      grantedPaths: ['src'],
    },
    composer: new FakeCheckpointComposer(),
    writerCapabilitiesSupported: true,
    startChild: async () => 'cand-x',
    ...over,
  });

  it('enforces the writer limit inside the claim transaction across overlapping ticks', async () => {
    const { p, team } = mk([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
      task({ id: 'c', paths: ['src/c.ts'] }),
    ]);
    const d = deferredStarts();
    const deps = tickDeps(p, { startChild: d.startChild as never });
    await Promise.all([schedulerTick(app, p, team.id, deps), schedulerTick(app, p, team.id, deps)]);
    expect([...new Set(d.starts)].sort()).toEqual(['a', 'b']);
    expect(d.starts).toHaveLength(2);
    expect(stateOf(team.id, 'c').state).toBe('queued');
  });

  it('resolves relative and absolute spellings to one claim identity', () => {
    const { team } = mk([
      task({ id: 'a', paths: ['src/foo.ts'] }),
      task({ id: 'b', paths: ['/proj/src/foo.ts'] }),
    ]);
    const writerIds = new Set(['a', 'b']);
    expect(
      claimChildSlot(
        app,
        team.id,
        'a',
        { paths: ['src/foo.ts'], resources: [], isWriter: true },
        { projectRoot: ROOT, writerTaskIds: writerIds },
      ),
    ).toMatchObject({ claimed: true });
    expect(
      claimChildSlot(
        app,
        team.id,
        'b',
        { paths: ['/proj/src/foo.ts'], resources: [], isWriter: true },
        { projectRoot: ROOT, writerTaskIds: writerIds },
      ),
    ).toEqual({ claimed: false, reason: 'conflict' });
  });

  it('rejects a checkpoint containing extra ineligible candidates', () => {
    const input = { teamId: 5, eligibleCandidateIds: ['cand-a'] };
    expect(
      validateCheckpoint(
        { revision: 'r', teamId: 5, includes: ['cand-a', 'cand-zzz'], immutable: true },
        input,
        ['cand-a'],
      ),
    ).toBe(false);
  });

  it('rejects changed approved scopes and read-only write operations', async () => {
    const { p, team } = mk([task({ id: 'a' })]);
    const widened = tickDeps(p, {
      grant: { ...tickDeps(p).grant, grantedOperations: ['file.write', 'file.read', 'shell.exec'] },
    });
    await expect(schedulerTick(app, p, team.id, widened)).rejects.toThrow(
      /stored approval binding/,
    );
    expect(() =>
      mk([task({ id: 'r', role: 'reviewer', mode: 'read-only', operations: ['file.write'] })]),
    ).toThrow(/write operations/);
    expect(() =>
      validatePlan(
        plan([task({ id: 'r', role: 'reviewer', mode: 'read-only', operations: ['file.write'] })]),
        ROOT,
      ),
    ).toThrow(/write operations/);
  });

  it('releases the hold on idle cancellation and guards release with held claims', async () => {
    const { p, team } = mk([task({ id: 'a' })]);
    const deps = tickDeps(p, { startChild: async () => 'cand-a' });
    await schedulerTick(app, p, team.id, deps);
    await flush();
    expect(stateOf(team.id, 'a').state).toBe('candidate_ready');
    cancelTeam(app, team.id);
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(0);

    const second = mk([task({ id: 'a2' })]);
    const d = deferredStarts();
    await schedulerTick(
      app,
      second.p,
      second.team.id,
      tickDeps(second.p, { startChild: d.startChild as never }),
    );
    expect(releaseTeamHold(app, 1, second.team.id)).toBe(false); // held claim remains
    cancelTeam(app, second.team.id);
    // Ownership is unresolved (reconciliation_required + held claim):
    // the hold must survive cancellation.
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(1);
  });

  it('applies the v47 team migration idempotently (superseded-database upgrade)', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations.slice(0, -1)); // through v47
    // Re-running the v47 SQL must not fail: an attempt-1 database
    // already has the tables when the runner reaches v47.
    for (const sql of teamExecutionMigration.sql) {
      db.statement(sql).run();
    }
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '47',
    });
    runMigrations(db, allMigrations);
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '103',
    });
    db.close();
  });
});

describe('attempt-4 regressions', () => {
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    appRef = app;
    runMigrations(app, allMigrations);
    app
      .statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
      )
      .run();
  });
  const mk = (tasks: TaskSpec[]) => {
    const p = plan(tasks);
    const team = createTeamAttempt(
      app,
      p,
      {
        approvalId: 'x',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write', 'file.read'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    return { p, team };
  };
  const tickDeps = (p: PlanRevision, over: Partial<SchedulerDeps> = {}): SchedulerDeps => ({
    projectRoot: ROOT,
    grant: {
      approvalId: 'x',
      revision: 1,
      graphDigest: graphDigest(p),
      authority: 'user',
      grantedOperations: ['file.write', 'file.read'],
      grantedPaths: ['src'],
    },
    composer: new FakeCheckpointComposer(),
    writerCapabilitiesSupported: true,
    startChild: async () => 'cand-x',
    ...over,
  });

  it('rejects read-only mode write operations regardless of role, unknown modes, and file.write without destinations', () => {
    expect(() =>
      validatePlan(plan([task({ id: 'w', mode: 'read-only', operations: ['file.write'] })]), ROOT),
    ).toThrow(/read-only/);
    expect(() => validatePlan(plan([task({ id: 'u', mode: 'admin' as never })]), ROOT)).toThrow(
      /unsupported mode/,
    );
    expect(() => validatePlan(plan([task({ id: 'n', paths: [] })]), ROOT)).toThrow(
      /approved destination/,
    );
    // Creation revalidates too.
    const p = plan([task({ id: 'n', paths: [] })]);
    expect(() =>
      createTeamAttempt(
        app,
        p,
        {
          approvalId: 'x',
          revision: 1,
          graphDigest: graphDigest(p),
          authority: 'user',
          grantedOperations: ['file.write'],
          grantedPaths: ['src'],
        },
        ROOT,
      ),
    ).toThrow(/approved destination/);
  });

  it('retains the writer slot for a reconciliation_required child', async () => {
    const { team } = mk([
      task({ id: 'a', paths: ['src/a.ts'] }),
      task({ id: 'b', paths: ['src/b.ts'] }),
      task({ id: 'c', paths: ['src/c.ts'] }),
    ]);
    const first = claimChildSlot(
      app,
      team.id,
      'a',
      { paths: ['src/a.ts'], resources: [], isWriter: true },
      { projectRoot: ROOT, writerTaskIds: new Set(['a', 'b', 'c']) },
    );
    expect(first.claimed).toBe(true);
    setChildState(app, (first as { child: { id: number } }).child.id, 'reconciliation_required');
    releaseChildClaims(app, (first as { child: { id: number } }).child.id);
    const second = claimChildSlot(
      app,
      team.id,
      'b',
      { paths: ['src/b.ts'], resources: [], isWriter: true },
      { projectRoot: ROOT, writerTaskIds: new Set(['a', 'b', 'c']) },
    );
    expect(second.claimed).toBe(true);
    const third = claimChildSlot(
      app,
      team.id,
      'c',
      { paths: ['src/c.ts'], resources: [], isWriter: true },
      { projectRoot: ROOT, writerTaskIds: new Set(['a', 'b', 'c']) },
    );
    expect(third).toEqual({ claimed: false, reason: 'slot' });
  });

  it('refuses hold release while a reconciliation_required child exists, even without claims', () => {
    const { team } = mk([task({ id: 'a', paths: ['src/a.ts'] })]);
    acquireTeamHold(app, 1, team.id);
    setChildState(app, listChildren(app, team.id)[0]!.id, 'reconciliation_required');
    expect(releaseTeamHold(app, 1, team.id)).toBe(false);
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(1);
  });

  it('an M0 reservation taken during compose blocks the claim: no launch, no hold', async () => {
    const { p, team } = mk([
      task({ id: 'base', paths: ['src/base.ts'] }),
      task({ id: 'a', paths: ['src/a.ts'], dependencies: ['base'] }),
    ]);
    const base = listChildren(app, team.id).find((c) => c.taskId === 'base')!;
    app
      .statement(
        "UPDATE team_children SET state = 'candidate_ready', checkpoint_revision = 'cp-0', candidate_id = 'cand-base' WHERE id = ?",
      )
      .run(base.id);
    const startChild = vi.fn(async () => 'cand-a');
    const deps = tickDeps(p, {
      startChild: startChild as never,
      composer: {
        compose(input: { teamId: number; eligibleCandidateIds: string[] }) {
          app
            .statement(
              "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (9001, 1, 'c', 'open', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
            )
            .run();
          app
            .statement(
              "INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (9001, 9001, 1, 'm0', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
            )
            .run();
          acquireReservation(app, { projectId: 1, runId: 9001 });
          return {
            revision: 'cp-1',
            teamId: input.teamId,
            includes: [...input.eligibleCandidateIds],
            immutable: true as const,
          };
        },
      } as never,
    });
    await schedulerTick(app, p, team.id, deps);
    expect(startChild).not.toHaveBeenCalled();
    expect(stateOf(team.id, 'a').state).toBe('waiting_for_resource');
    expect(
      app.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(0);
  });

  const teamExecutionV38Sql: readonly string[] = [
    `CREATE TABLE team_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      graph_digest TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      generation INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_team_attempts_digest
      ON team_attempts (project_id, revision, graph_digest)`,
    `CREATE TABLE team_children (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      task_id TEXT NOT NULL,
      role TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      checkpoint_revision TEXT,
      operation_id TEXT,
      launch_claimed_at TEXT,
      candidate_id TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (team_id, task_id)
    )`,
    `CREATE INDEX idx_team_children_team ON team_children (team_id, state)`,
    `CREATE TABLE team_project_holds (
      project_id INTEGER PRIMARY KEY,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
    `CREATE TABLE team_path_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      child_id INTEGER NOT NULL REFERENCES team_children(id),
      canonical_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
    `CREATE INDEX idx_team_path_claims_team ON team_path_claims (team_id, state)`,
    `UPDATE app_meta SET value = '38' WHERE key = 'schema_version'`,
  ];

  it('v49 forward-upgrades the actual v38 schema and a fresh attempt then works', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 38),
    );
    runMigrations(db, [{ version: 38, name: 'team_execution', sql: teamExecutionV38Sql }]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, created_at, updated_at) VALUES (1, 1, 'd', 'x', 't', 't')",
    ).run();
    runMigrations(db, allMigrations);
    runMigrations(db, allMigrations); // second run: idempotent
    expect(db.statement('SELECT status FROM team_attempts WHERE id = 1').get()).toEqual({
      status: 'cancelled',
    });
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      db,
      p,
      {
        approvalId: 'y',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    expect(getTeamAttempt(db, team.id)!.grantedOperations).toEqual(['file.write']);
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '103',
    });
    db.close();
  });

  it('accepts the original v47 ledger as a known predecessor and upgrades it', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 47),
    );
    runMigrations(db, [
      { version: 47, name: 'team_execution', sql: teamExecutionMigrationV47OriginalSql },
    ]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, approval_revision, authority, created_at, updated_at) VALUES (1, 1, 'd', 'x', 1, 'user', 't', 't')",
    ).run();
    runMigrations(db, allMigrations);
    runMigrations(db, allMigrations); // second run: idempotent
    expect(db.statement('SELECT status FROM team_attempts WHERE id = 1').get()).toEqual({
      status: 'cancelled',
    });
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      db,
      p,
      {
        approvalId: 'y',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    expect(getTeamAttempt(db, team.id)!.approvalRevision).toBe(1);
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '103',
    });
    db.close();
  });

  it('still rejects unrelated checksum drift for version 47', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, [
      { version: 47, name: 'team_execution', sql: ['CREATE TABLE bogus (id INTEGER)'] },
    ]);
    expect(() => runMigrations(db, allMigrations)).toThrow(/checksum mismatch/i);
    db.close();
  });

  // Review 99320da1 [0]: a database already upgraded by the
  // attempt-4 v49 (grant columns only) must be repaired by v50.
  it('v50 repairs a database already upgraded by the original v49', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 38),
    );
    runMigrations(db, [{ version: 38, name: 'team_execution', sql: teamExecutionV38Sql }]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, created_at, updated_at) VALUES (1, 1, 'd', 'x', 't', 't')",
    ).run();
    // Attempt-4 state: only v49 applied (grant columns added, attempt cancelled).
    runMigrations(
      db,
      allMigrations.filter((m) => m.version <= 49),
    );
    expect(() => db.statement('SELECT approval_revision FROM team_attempts').all()).toThrow(
      /no such column: approval_revision/,
    );
    runMigrations(db, allMigrations); // v50 repairs
    runMigrations(db, allMigrations); // second run: idempotent
    expect(db.statement('SELECT status FROM team_attempts WHERE id = 1').get()).toEqual({
      status: 'cancelled',
    });
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(
      db,
      p,
      {
        approvalId: 'y',
        revision: 1,
        graphDigest: graphDigest(p),
        authority: 'user',
        grantedOperations: ['file.write'],
        grantedPaths: ['src'],
      },
      ROOT,
    );
    expect(getTeamAttempt(db, team.id)!.approvalRevision).toBe(1);
    db.close();
  });

  // Review 99320da1 [1]: migration cancellation must clean up idle
  // children and release proven-idle project holds.
  it('upgrade cancels idle children and releases proven-idle holds', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 38),
    );
    runMigrations(db, [{ version: 38, name: 'team_execution', sql: teamExecutionV38Sql }]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, created_at, updated_at) VALUES (1, 1, 'd', 'x', 't', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (1, 'a', 'writer', 'queued', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (1, 1, 'held', 't')",
    ).run();
    runMigrations(db, allMigrations);
    expect(db.statement('SELECT state FROM team_children WHERE id = 1').get()).toEqual({
      state: 'cancelled',
    });
    expect(
      db.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(0);
    db.statement(
      "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (9001, 1, 'c', 'open', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (9001, 9001, 1, 'm0', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    ).run();
    expect(() => acquireReservation(db, { projectId: 1, runId: 9001 })).not.toThrow();
    db.close();
  });

  it('upgrade pauses uncertain children and retains their project hold', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 38),
    );
    runMigrations(db, [{ version: 38, name: 'team_execution', sql: teamExecutionV38Sql }]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, created_at, updated_at) VALUES (1, 1, 'd', 'x', 't', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (1, 'a', 'writer', 'running', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (1, 1, 'held', 't')",
    ).run();
    runMigrations(db, allMigrations);
    expect(db.statement('SELECT state FROM team_children WHERE id = 1').get()).toEqual({
      state: 'reconciliation_required',
    });
    expect(
      db.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(1);
    db.statement(
      "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (9001, 1, 'c', 'open', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (9001, 9001, 1, 'm0', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    ).run();
    expect(() => acquireReservation(db, { projectId: 1, runId: 9001 })).toThrow(
      /project hold|reserved by run 1/i,
    );
    db.close();
  });

  // Review 99320da1 [2]: a failed v49 must not rewrite the recorded
  // original v47 checksum; the retry then succeeds.
  it('preserves the original v47 checksum when a later migration fails, then retries', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 47),
    );
    runMigrations(db, [
      { version: 47, name: 'team_execution', sql: teamExecutionMigrationV47OriginalSql },
    ]);
    const before = db
      .statement('SELECT checksum FROM schema_migrations WHERE version = 47')
      .get() as { checksum: string };
    const broken = allMigrations.map((m) =>
      m.version === 49
        ? {
            ...m,
            up: () => {
              throw new Error('injected v49 failure');
            },
          }
        : m,
    );
    expect(() => runMigrations(db, broken)).toThrow(/injected v49 failure/);
    expect(db.statement('SELECT checksum FROM schema_migrations WHERE version = 47').get()).toEqual(
      before,
    );
    expect(db.statement('SELECT * FROM schema_migrations WHERE version = 49').all()).toHaveLength(
      0,
    );
    runMigrations(db, allMigrations); // retry succeeds
    expect(db.statement('SELECT checksum FROM schema_migrations WHERE version = 47').get()).toEqual(
      before,
    );
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '103',
    });
    db.close();
  });

  // Review 4e6bbc68 [0]: v49 must handle each one-column partial
  // shape, preserving existing values and cancelling unbound rows.
  it.each([
    ['granted_paths', 'granted_operations', '["file.write"]', 'granted_operations'],
    ['granted_operations', 'granted_paths', '["src"]', 'granted_paths'],
  ] as const)(
    'v49 adds only the missing grant column when %s is absent',
    (dropColumn, keepColumn, keptValue, _expectedColumn) => {
      const db = openDatabase({ path: ':memory:' });
      runMigrations(
        db,
        allMigrations.filter((m) => m.version <= 48),
      );
      db.db.exec(`ALTER TABLE team_attempts DROP COLUMN ${dropColumn}`);
      db.statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
      ).run();
      db.statement(
        `INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, ${keepColumn}, approval_revision, authority, created_at, updated_at) VALUES (1, 1, 'd', 'x', ?, 1, 'user', 't', 't')`,
      ).run(keptValue);
      runMigrations(
        db,
        allMigrations.filter((m) => m.version <= 49),
      );
      expect(
        db.statement(`SELECT ${keepColumn} AS v FROM team_attempts WHERE id = 1`).get(),
      ).toEqual({ v: keptValue });
      expect(
        db.statement(`SELECT ${dropColumn} AS v FROM team_attempts WHERE id = 1`).get(),
      ).toEqual({ v: '[]' });
      expect(db.statement('SELECT status FROM team_attempts WHERE id = 1').get()).toEqual({
        status: 'cancelled',
      });
      // Bind a fresh attempt BEFORE the final rerun, so the rerun is
      // proven to preserve an existing binding (not just a fresh insert).
      runMigrations(db, allMigrations); // v50 + v51
      const p = plan([task({ id: 'a' })]);
      const team = createTeamAttempt(
        db,
        p,
        {
          approvalId: 'y',
          revision: 1,
          graphDigest: graphDigest(p),
          authority: 'user',
          grantedOperations: ['file.write'],
          grantedPaths: ['src'],
        },
        ROOT,
      );
      runMigrations(db, allMigrations); // rerun: all versions skipped
      const reloaded = getTeamAttempt(db, team.id)!;
      expect(reloaded.status).toBe('active');
      expect(reloaded.approvalId).toBe('y');
      expect(reloaded.approvalRevision).toBe(1);
      expect(reloaded.graphDigest).toBe(graphDigest(p));
      expect(reloaded.grantedOperations).toEqual(['file.write']);
      expect(reloaded.grantedPaths).toEqual(['src']);
      // The original unbound row stays cancelled with its retained value.
      expect(db.statement('SELECT status FROM team_attempts WHERE id = 1').get()).toEqual({
        status: 'cancelled',
      });
      expect(
        db.statement(`SELECT ${keepColumn} AS v FROM team_attempts WHERE id = 1`).get(),
      ).toEqual({ v: keptValue });
      db.close();
    },
  );

  // Review 4e6bbc68 [1]: a ready child is an idle cancellable state
  // for migration cleanup as well as for normal cancellation.
  it('upgrade cancels a ready child and releases its proven-idle hold', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 38),
    );
    runMigrations(db, [{ version: 38, name: 'team_execution', sql: teamExecutionV38Sql }]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, created_at, updated_at) VALUES (1, 1, 'd', 'x', 't', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (1, 'a', 'writer', 'ready', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (1, 1, 'held', 't')",
    ).run();
    runMigrations(db, allMigrations);
    expect(db.statement('SELECT state FROM team_children WHERE id = 1').get()).toEqual({
      state: 'cancelled',
    });
    expect(
      db.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(0);
    db.close();
  });

  // Review 74dafc96 [1]: attempt-6 databases recorded v50 (SQL-only
  // checksum), so editing the v50 hook was silently skipped. v51
  // must cancel ready children of cancelled attempts on upgrade.
  it('v51 cancels ready children of cancelled attempts on an attempt-6 v50 ledger', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version <= 49),
    );
    // Attempt-6 v50: same SQL (same checksum) but the pre-attempt-7
    // hook, which did not treat ready as idle.
    const parentV50 = {
      ...teamExecutionUpgrade2Migration,
      up: (app: AppDatabase) => {
        app.db.exec("UPDATE team_attempts SET status = 'cancelled' WHERE status = 'active'");
      },
    };
    runMigrations(db, [parentV50]);
    db.statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')",
    ).run();
    db.statement(
      "INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, approval_revision, authority, created_at, updated_at) VALUES (1, 1, 'd', 'x', 1, 'user', 't', 't')",
    ).run();
    db.statement("UPDATE team_attempts SET status = 'cancelled' WHERE id = 1").run();
    db.statement(
      "INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (1, 'a', 'writer', 'ready', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (1, 'b', 'writer', 'running', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (1, 1, 'held', 't')",
    ).run();
    db.statement(
      "INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (1, 2, '/proj/src/b.ts', 'file', 'held', 't')",
    ).run();
    runMigrations(db, allMigrations); // v50 skipped (already recorded); v51 applies
    runMigrations(db, allMigrations); // rerun: idempotent
    expect(db.statement("SELECT state FROM team_children WHERE task_id = 'a'").get()).toEqual({
      state: 'cancelled',
    });
    expect(db.statement("SELECT state FROM team_children WHERE task_id = 'b'").get()).toEqual({
      state: 'running',
    });
    // Uncertain ownership: the running sibling's hold is retained.
    expect(
      db.statement("SELECT * FROM team_project_holds WHERE state = 'held'").all(),
    ).toHaveLength(1);
    expect(db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()).toEqual({
      value: '103',
    });
    db.close();
  });
});
