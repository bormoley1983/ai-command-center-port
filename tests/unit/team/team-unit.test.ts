import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { FakeCheckpointComposer, validateCheckpoint } from '../../../src/server/team/checkpoint.js';
import { checkApproval, graphDigest, pathOverlaps, validatePlan, type PlanRevision, type TaskSpec } from '../../../src/server/team/plan.js';
import { acquireTeamHold, cancelTeam, createTeamAttempt, getTeamAttempt, listChildren, releaseChildClaims, releaseTeamHold, setChildState } from '../../../src/server/team/store.js';
import { schedulerTick } from '../../../src/server/team/scheduler.js';
import { claimChildSlot } from '../../../src/server/team/store.js';

const ROOT = '/proj';
const task = (partial: Partial<TaskSpec> & Pick<TaskSpec, 'id'>): TaskSpec => ({
  role: 'writer', mode: 'writer', operations: ['file.write'], paths: ['src/a.ts'],
  resources: [], dependencies: [], ...partial,
});
const plan = (tasks: TaskSpec[]): PlanRevision => ({
  projectId: 1, teamAttemptId: 't', revision: 1, tasks,
  verificationSteps: [], sharedResources: [], policyRefs: [],
});

describe('plan branches', () => {
  it('rejects empty ids, writer-mode non-writers and read-only writers with shell', () => {
    expect(() => validatePlan(plan([task({ id: '' })]), ROOT)).toThrow(/non-empty/);
    expect(() => validatePlan(plan([task({ id: 'r', role: 'reviewer', mode: 'writer' })]), ROOT)).toThrow(/read-only/);
    expect(() => validatePlan(plan([task({ id: 'w', role: 'coordinator', mode: 'read-only', operations: ['shell.exec'] })]), ROOT)).toThrow(/shell/);
  });
  it('pathOverlaps respects component boundaries', () => {
    expect(pathOverlaps('/a/b', '/a/bc')).toBe(false);
    expect(pathOverlaps('/a/b', '/a/b/c')).toBe(true);
    expect(pathOverlaps('/a/b', '/a/b')).toBe(true);
  });
  it('checkApproval binds revision and digest', () => {
    const p = plan([task({ id: 'a' })]);
    const grant = { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user', grantedOperations: [], grantedPaths: [] };
    expect(() => checkApproval(p, grant)).not.toThrow();
    expect(() => checkApproval({ ...p, revision: 2 }, grant)).toThrow(/revision/);
    expect(() => checkApproval(plan([task({ id: 'a', paths: ['src/z.ts'] })]), grant)).toThrow(/digest/);
  });
});

describe('checkpoint validation', () => {
  it('rejects blocked, non-immutable and incomplete checkpoints', () => {
    const input = { teamId: 7, eligibleCandidateIds: ['c1', 'c2'] };
    expect(validateCheckpoint({ status: 'blocked', reason: 'x' }, input, ['c1'])).toBe(false);
    expect(validateCheckpoint({ revision: 'r', teamId: 7, includes: ['c1'], immutable: true }, input, ['c1', 'c2'])).toBe(false);
    const ok = new FakeCheckpointComposer().compose(input);
    expect(validateCheckpoint(ok, input, ['c1', 'c2'])).toBe(true);
    expect(validateCheckpoint(ok, { teamId: 8, eligibleCandidateIds: ['c1'] }, ['c1'])).toBe(false);
    const dup = new FakeCheckpointComposer().compose({ teamId: 7, eligibleCandidateIds: ['c1', 'c1', 'c2'] });
    expect((dup as { includes: string[] }).includes).toEqual(['c1', 'c2']);
    expect(new FakeCheckpointComposer().compose(input)).toEqual(ok); // deterministic
  });
});

describe('store branches', () => {
  it('acquireTeamHold is idempotent for the owner and rejects another team', () => {
    const p = plan([task({ id: 'a' })]);
    const t1 = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    const p2 = plan([task({ id: 'b' })]);
    const t2 = createTeamAttempt(app, p2, { approvalId: 'y', revision: 1, graphDigest: graphDigest(p2), authority: 'user' });
    acquireTeamHold(app, 1, t1.id); acquireTeamHold(app, 1, t1.id);
    expect(() => acquireTeamHold(app, 1, t2.id)).toThrow(/already held by team/);
    expect(releaseTeamHold(app, 1, t2.id)).toBe(false);
  });
  it('cancelTeam leaves terminal children untouched', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    setChildState(app, listChildren(app, team.id)[0]!.id, 'candidate_ready', { candidateId: 'cand-a' });
    expect(cancelTeam(app, team.id)).toEqual([]);
    expect(listChildren(app, team.id)[0]!.state).toBe('candidate_ready');
  });
  it('schedulerTick rejects an unknown project and a mismatched registered root', async () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    const deps = { projectRoot: ROOT, grant: { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user', grantedOperations: ['file.write'], grantedPaths: ['src'] }, composer: new FakeCheckpointComposer(), writerCapabilitiesSupported: true, startChild: async () => 'cand-a' };
    const p42 = { ...p, projectId: 42 };
    await expect(schedulerTick(app, p42, team.id, { ...deps, grant: { ...deps.grant, graphDigest: graphDigest(p42) } })).rejects.toThrow(/stored approval binding/);
    const team42 = createTeamAttempt(app, p42, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p42), authority: 'user' });
    await expect(schedulerTick(app, p42, team42.id, { ...deps, grant: { ...deps.grant, graphDigest: graphDigest(p42) } })).rejects.toThrow(/project 42 not found/);
    await expect(schedulerTick(app, p, team.id, { ...deps, projectRoot: '/other' })).rejects.toThrow(/registered project identity/);
    await expect(schedulerTick(app, p, 9999, deps)).rejects.toThrow(/team attempt 9999 not found/);
  });
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.statement("INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')").run();
  });
  it('createTeamAttempt rejects a binding mismatch and getTeamAttempt misses cleanly', () => {
    const p = plan([task({ id: 'a' })]);
    expect(() => createTeamAttempt(app, p, { approvalId: 'x', revision: 2, graphDigest: graphDigest(p), authority: 'user' }))
      .toThrow(/approval binding/);
    expect(getTeamAttempt(app, 999)).toBeUndefined();
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    expect(team.status).toBe('active');
    expect(team.generation).toBe(1);
    expect(listChildren(app, team.id)).toHaveLength(1);
  });
  it('setChildState supports checkpoint/candidate extras and releaseChildClaims is safe', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    const child = listChildren(app, team.id)[0]!;
    setChildState(app, child.id, 'candidate_ready', { candidateId: 'cand-a', checkpointRevision: 'ckpt-1' });
    expect(listChildren(app, team.id)[0]!.candidateId).toBe('cand-a');
    expect(() => releaseChildClaims(app, child.id)).not.toThrow();
  });
});

describe('scheduler/store remaining branches', () => {
  let app: AppDatabase;
  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.statement("INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', '/proj', 0, '2026-06-01T12:00:00.000Z')").run();
  });
  it('tick on a cancelled team returns silently and claim on a starting child is ineligible', async () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    const deps = { projectRoot: ROOT, grant: { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user', grantedOperations: ['file.write'], grantedPaths: ['src'] }, composer: new FakeCheckpointComposer(), writerCapabilitiesSupported: true, startChild: async () => 'cand-a' };
    setChildState(app, listChildren(app, team.id)[0]!.id, 'starting');
    expect(claimChildSlot(app, team.id, 'a', task({ id: 'a' }))).toEqual({ claimed: false, reason: 'ineligible' });
    cancelTeam(app, team.id);
    await expect(schedulerTick(app, p, team.id, deps)).resolves.toBeUndefined();
  });
  it('cancelTeam reconciles a running child and bumps the generation', () => {
    const p = plan([task({ id: 'a' })]);
    const team = createTeamAttempt(app, p, { approvalId: 'x', revision: 1, graphDigest: graphDigest(p), authority: 'user' });
    setChildState(app, listChildren(app, team.id)[0]!.id, 'running');
    const trace = cancelTeam(app, team.id);
    expect(trace).toEqual([{ childId: 1, taskId: 'a', from: 'running', to: 'reconciliation_required' }]);
    expect(getTeamAttempt(app, team.id)!.generation).toBe(2);
    expect(getTeamAttempt(app, team.id)!.status).toBe('cancelled');
  });
});
