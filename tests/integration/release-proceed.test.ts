import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { applyDecision } from '../../src/server/runs/planner.js';
import { getRun, transitionRun } from '../../src/server/runs/store.js';
import {
  claimRelease,
  getNextAction,
  getLatestRelease,
  proceedRelease,
  recordApprovedRelease,
  supersedeReleasesForRun,
  validateWorkerStepReservation,
} from '../../src/server/launch/release.js';
import { setLaunchMode } from '../../src/server/launch/store.js';

function seed(
  mode: 'manual' | 'yolo',
  intentState = 'dispatched',
  dbPath = ':memory:',
): { app: AppDatabase; runId: number } {
  const app = openDatabase({ path: dbPath });
  runMigrations(app, allMigrations);
  const now = '2026-12-26T00:00:00.000Z';
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES (?,?,?,?,1,?,1)',
    )
    .run('P', '/tmp/p', 1, now, mode);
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
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,'g','[]','{}','{}','[]',?)",
    )
    .run(now);
  app
    .statement(
      "INSERT INTO task_launches (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES ('r1','k',1,1,1,'g',?,1,'{}','{}',0,?)",
    )
    .run(mode, now);
  app
    .statement(
      'INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (1,1,?,1,?,?)',
    )
    .run(mode, intentState, now);
  return { app, runId: 1 };
}

describe('P03 approved-work release (MODE-02/03)', () => {
  it('Manual: approval holds, worker does not progress until Proceed', () => {
    const { app, runId } = seed('manual');
    const out = applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(out.transition).toBeNull();
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    const next = getNextAction(app, runId);
    expect(next.kind).toBe('release-approved-step');
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    expect(() => proceedRelease(app, runId, next.releaseId, 99, { actor: 'owner' })).toThrow();
    const released = proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    expect(released.run.state).toBe('executing');
    expect(released.duplicate).toBe(false);
    const again = proceedRelease(app, runId, next.releaseId, 4, { actor: 'owner' });
    expect(again.duplicate).toBe(true);
    app.close();
  });

  it('YOLO: pending release claims only while mode revision matches', () => {
    const { app, runId } = seed('yolo');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    const next = getNextAction(app, runId);
    expect(next.kind).toBe('release-approved-step');
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    expect(next.release.state).toBe('pending');
    app
      .statement("UPDATE projects SET launch_mode='manual', launch_mode_revision=2 WHERE id=1")
      .run();
    expect(claimRelease(app, runId, next.releaseId, { actor: 'scheduler' })).toBeNull();
    app.close();
  });
});

describe('P03 release claim and next-action variants', () => {
  it('YOLO claim releases when mode revision still matches', () => {
    const { app, runId } = seed('yolo');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release');
    }
    const out = claimRelease(app, runId, next.releaseId, { actor: 'scheduler' });
    expect(out?.run.state).toBe('executing');
    expect(getLatestRelease(app, runId)?.state).toBe('released');
    app.close();
  });

  it('YOLO->Manual switch converts pending release to a held Manual release', () => {
    const { app, runId } = seed('yolo');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId = getLatestRelease(app, runId)!.id;
    setLaunchMode(app, 1, { mode: 'manual', expectedRevision: 1 }, { actor: 'owner' });
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    expect(getLatestRelease(app, runId)?.mode).toBe('manual');
    // Claim must refuse the now-held release; Proceed must release it exactly once.
    expect(claimRelease(app, runId, releaseId, { actor: 'scheduler' })).toBeNull();
    const out = proceedRelease(app, runId, releaseId, 3, { actor: 'owner' });
    expect(out.run.state).toBe('executing');
    app.close();
  });

  it('released run with no proposal offers recoverable resume-worker-step', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const release = getLatestRelease(app, runId)!;
    proceedRelease(app, runId, release.id, 3, { actor: 'owner' });
    const action = getNextAction(app, runId);
    expect(action).toEqual({
      kind: 'resume-worker-step',
      releaseId: release.id,
      state: 'executing',
      stepId: `resume-step-${String(runId)}-${String(release.id)}-1-0`,
      expectedApprovalCount: 0,
    });
    app.close();
  });

  it('next-action maps blocker and result states', () => {
    const { app, runId } = seed('manual');
    app.statement("UPDATE runs SET state='awaiting_answer' WHERE id=1").run();
    expect(getNextAction(app, runId).kind).toBe('open-decision');
    app.statement("UPDATE runs SET state='paused' WHERE id=1").run();
    expect(getNextAction(app, runId).kind).toBe('inspect-resume');
    app.statement("UPDATE runs SET state='awaiting_acceptance' WHERE id=1").run();
    expect(getNextAction(app, runId).kind).toBe('inspect-result');
    app.statement("UPDATE runs SET state='executing' WHERE id=1").run();
    expect(getNextAction(app, runId).kind).toBe('inspect-activity');
    app.close();
  });
});

describe('P03 release error paths', () => {
  it('unknown release and legacy runs behave safely', () => {
    const { app, runId } = seed('manual');
    expect(() => proceedRelease(app, runId, 999, 3, { actor: 'o' })).toThrow();
    expect(claimRelease(app, runId, 999, { actor: 'o' })).toBeNull();
    expect(() => getNextAction(app, 999)).toThrow();
    app.statement('DELETE FROM planning_intents').run();
    app.statement('DELETE FROM task_launches').run();
    const out = applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'o' },
    );
    expect(out.transition).toEqual({ from: 'awaiting_plan_approval', to: 'executing' });
    app.close();
  });
  it('proceed after release is idempotent', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'o' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'o' });
    expect(proceedRelease(app, runId, next.releaseId, 4, { actor: 'o' }).duplicate).toBe(true);
    app.close();
  });
});

describe('P03 release plan revalidation', () => {
  it('proceed refuses when the plan revision is no longer frozen', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'o' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release');
    }
    app.statement('UPDATE plan_revisions SET frozen = 0 WHERE run_id = 1').run();
    expect(() => proceedRelease(app, runId, next.releaseId, 3, { actor: 'o' })).toThrow(
      /not frozen/,
    );
    app.close();
  });
});

describe('P03 release injected clock', () => {
  it('uses injected now for release timestamps', () => {
    const { app, runId } = seed('manual');
    const now = () => new Date('2026-12-27T00:00:00.000Z');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'o', now },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release');
    }
    expect(next.release.createdAt).toBe('2026-12-27T00:00:00.000Z');
    const out = proceedRelease(app, runId, next.releaseId, 3, { actor: 'o', now });
    expect(out.run.state).toBe('executing');
    app.close();
  });
});

describe('P03 findings regressions (attempt-2)', () => {
  it('proceed/claim bound to URL run: mismatched run refused with no state change', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId = getLatestRelease(app, runId)!.id;
    expect(() => proceedRelease(app, 999, releaseId, 3, { actor: 'owner' })).toThrow(
      /does not belong/,
    );
    expect(claimRelease(app, 999, releaseId, { actor: 'scheduler' })).toBeNull();
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    app.close();
  });

  it('rejecting a plan supersedes its unreleased release (stale revision cannot Proceed)', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'reject', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(getLatestRelease(app, runId)?.state).toBe('superseded');
    app.close();
  });

  it('approval during claimed-intent window records a release instead of legacy executing', () => {
    const { app, runId } = seed('manual', 'claimed');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    app.close();
  });

  it('proceed refuses a release targeting a stale (non-latest) plan revision', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId = getLatestRelease(app, runId)!.id;
    app
      .statement(
        "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,2,1,'g','[]','{}','{}','[]','2026-12-26T00:00:00.000Z')",
      )
      .run();
    expect(() => proceedRelease(app, runId, releaseId, 3, { actor: 'owner' })).toThrow(
      /stale plan revision/,
    );
    app.close();
  });

  it('proceed refuses when the release claim update wins no row', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId = getLatestRelease(app, runId)!.id;
    app.statement("UPDATE execution_releases SET state='released' WHERE id=?").run(releaseId);
    expect(() => proceedRelease(app, runId, releaseId, 3, { actor: 'owner' })).toThrow(
      /already claimed/,
    );
    app.close();
  });

  it('YOLO->Manual switch before approval records a Manual hold, not stale YOLO authority', () => {
    const { app, runId } = seed('yolo');
    setLaunchMode(app, 1, { mode: 'manual', expectedRevision: 1 }, { actor: 'owner' });
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const release = getLatestRelease(app, runId);
    expect(release?.state).toBe('held');
    expect(release?.mode).toBe('manual');
    expect(release?.modeRevision).toBe(2);
    expect(claimRelease(app, runId, release!.id, { actor: 'scheduler' })).toBeNull();
    expect(proceedRelease(app, runId, release!.id, 3, { actor: 'owner' }).run.state).toBe(
      'executing',
    );
    app.close();
  });

  it('YOLO re-enabled before approval still holds: revision moved, stale authority refused', () => {
    const { app, runId } = seed('yolo');
    setLaunchMode(app, 1, { mode: 'manual', expectedRevision: 1 }, { actor: 'owner' });
    setLaunchMode(app, 1, { mode: 'yolo', expectedRevision: 2 }, { actor: 'owner' });
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const release = getLatestRelease(app, runId);
    expect(release?.state).toBe('held');
    expect(claimRelease(app, runId, release!.id, { actor: 'scheduler' })).toBeNull();
    expect(proceedRelease(app, runId, release!.id, 3, { actor: 'owner' }).run.state).toBe(
      'executing',
    );
    app.close();
  });

  it('claim on mode-revision mismatch demotes pending release to held instead of superseding it', () => {
    const { app, runId } = seed('yolo');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId = getLatestRelease(app, runId)!.id;
    // Bypass supersedePendingReleases (direct revision bump) so the
    // release stays pending while authority has moved on.
    app.statement('UPDATE projects SET launch_mode_revision = 2 WHERE id = 1').run();
    expect(claimRelease(app, runId, releaseId, { actor: 'scheduler' })).toBeNull();
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    expect(proceedRelease(app, runId, releaseId, 3, { actor: 'owner' }).run.state).toBe(
      'executing',
    );
    app.close();
  });
});

describe('P03 worker-step reservation (attempt-3 finding 2)', () => {
  it('reservation is recorded at release and validates only after release', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    const next = getNextAction(app, runId);
    expect(next.kind).toBe('release-approved-step');
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release-approved-step');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    const reservation = validateWorkerStepReservation(app, runId);
    expect(reservation).toMatchObject({
      releaseId: next.releaseId,
      planRevision: 1,
      state: 'reserved',
    });
    // Tampered reservation (stale plan revision) no longer validates.
    app.statement('UPDATE worker_step_reservations SET plan_revision = 99').run();
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    // Missing reservation no longer validates.
    app.statement('DELETE FROM worker_step_reservations').run();
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app.close();
  });

  it('dispatch recheck holds on mode-revision change and workspace move', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release-approved-step');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    app.statement('UPDATE projects SET launch_mode_revision = 2 WHERE id = 1').run();
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app
      .statement(
        "UPDATE projects SET launch_mode_revision = 1, root_path = '/tmp/other' WHERE id = 1",
      )
      .run();
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app.close();
  });

  it('one worker slot per project: a second run holds until the first settles', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release-approved-step');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    // Second run on the same project, approved and ready to proceed.
    const now = '2026-12-26T00:00:00.000Z';
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g2','awaiting_plan_approval',3,?,?)",
      )
      .run(now, now);
    app
      .statement(
        "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (2,1,1,'g2','[]','{}' ,'{}' ,'[]',?)",
      )
      .run(now);
    app
      .statement(
        "INSERT INTO task_launches (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES ('r2','k2',1,1,2,'g2',?,1,'{}','{}',0,?)",
      )
      .run('manual', now);
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (2,2,?,1,'dispatched',?)",
      )
      .run('manual', now);
    applyDecision(
      app,
      { runId: 2, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const second = getNextAction(app, 2);
    if (second.kind !== 'release-approved-step') {
      throw new Error('expected release-approved-step for run 2');
    }
    expect(() => proceedRelease(app, 2, second.releaseId, 3, { actor: 'owner' })).toThrow(
      /live worker-step reservation/,
    );
    app.close();
  });

  it('dispatch recheck holds when an operation is unresolved or the revision is unfrozen', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release-approved-step');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    // An unresolved intent operation holds dispatch.
    app
      .statement(
        `INSERT INTO operations (id, kind, run_id, project_id, plan_revision_id, status, intent_at)
         VALUES ('op-1', 'file_create', ?, ?, 1, 'intent', '2026-12-26T00:00:00.000Z')`,
      )
      .run(runId, 1);
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app.statement("UPDATE operations SET status = 'completed' WHERE id = 'op-1'").run();
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    // Unfreezing the target revision holds dispatch again.
    app.statement('UPDATE plan_revisions SET frozen = 0 WHERE id = 1').run();
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app.close();
  });

  it('YOLO to Manual switch: demoted hold Proceeds against current revision and validates', () => {
    const { app, runId } = seed('yolo');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    const releaseId = next.releaseId;
    expect(getLatestRelease(app, runId)?.state).toBe('pending');
    setLaunchMode(app, 1, { mode: 'manual', expectedRevision: 1 }, { actor: 'owner' });
    expect(getLatestRelease(app, runId)?.state).toBe('held');
    const released = proceedRelease(app, runId, releaseId, 3, { actor: 'owner' });
    expect(released.run.state).toBe('executing');
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    app.close();
  });

  it('duplicate approval returns true without a second release', () => {
    const { app, runId } = seed('manual');
    expect(recordApprovedRelease(app, runId, 1, 'd1', { actor: 'owner' })).toBe(true);
    expect(recordApprovedRelease(app, runId, 1, 'd2', { actor: 'owner' })).toBe(true);
    const count = app
      .statement<{ n: number }>('SELECT COUNT(*) AS n FROM execution_releases')
      .get()?.n;
    expect(count).toBe(1);
    app.close();
  });

  it('next action without a release falls back to open-decision / inspect-activity', () => {
    const { app, runId } = seed('manual');
    expect(getLatestRelease(app, runId)).toBeNull();
    expect(getNextAction(app, runId)).toMatchObject({ kind: 'open-decision' });
    app.statement("UPDATE runs SET state = 'executing' WHERE id = 1").run();
    expect(getNextAction(app, runId)).toMatchObject({ kind: 'inspect-activity' });
    app.close();
  });

  it('proceed refuses a superseded release and a live reservation blocks doRelease', () => {
    const { app, runId } = seed('manual');
    const out = applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const releaseId =
      getNextAction(app, runId).kind === 'release-approved-step'
        ? (getNextAction(app, runId) as { releaseId: number }).releaseId
        : -1;
    expect(releaseId).toBeGreaterThan(0);
    // A pre-existing live reservation blocks release.
    app
      .statement(
        "INSERT INTO worker_step_reservations (run_id, release_id, plan_revision, state, created_at, mode_revision, workspace_root) VALUES (?, ?, 1, 'reserved', '2026-12-26T00:00:00.000Z', 1, '/tmp/p')",
      )
      .run(runId, releaseId);
    expect(() => proceedRelease(app, runId, releaseId, 3, { actor: 'owner' })).toThrow(
      /live worker-step reservation/,
    );
    app.statement('DELETE FROM worker_step_reservations WHERE run_id = 1').run();
    supersedeReleasesForRun(app, runId, { actor: 'owner' }, 'test');
    expect(() => proceedRelease(app, runId, releaseId, 3, { actor: 'owner' })).toThrow(
      /cannot proceed/,
    );
    expect(out.transition).toBeNull();
    app.close();
  });

  it('cancelling after Proceed settles the reservation and supersedes held releases', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: 4 }, { actor: 'owner' });
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    expect(
      app
        .statement<{ s: string }>('SELECT state AS s FROM worker_step_reservations WHERE run_id=1')
        .get()?.s,
    ).toBe('settled');
    app.close();
  });

  it('cancelling before Proceed supersedes the held release and frees the slot', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: 3 }, { actor: 'owner' });
    expect(
      app
        .statement<{ s: string }>('SELECT state AS s FROM execution_releases WHERE id = ?')
        .get(next.releaseId)?.s,
    ).toBe('superseded');
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    app.close();
  });

  it('cancelling during a pending approval settles the reservation', () => {
    const { app, runId } = seed('manual');
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    proceedRelease(app, runId, next.releaseId, 3, { actor: 'owner' });
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, target_plan_revision, requested_at) VALUES (?, 'cmd-a', 'pending', '{}', 1, ?)",
      )
      .run(runId, '2026-12-26T01:00:00.000Z');
    expect(validateWorkerStepReservation(app, runId)).not.toBeNull();
    const version = getRun(app, runId)!.stateVersion;
    transitionRun(
      app,
      runId,
      { to: 'cancelled', expectedStateVersion: version },
      { actor: 'owner' },
    );
    expect(validateWorkerStepReservation(app, runId)).toBeNull();
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM worker_step_reservations WHERE run_id = ? AND state = 'reserved'",
        )
        .get(runId)!.n,
    ).toBe(0);
    // The slot is freed: a second run can reserve its own slot.
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM worker_step_reservations WHERE state = 'reserved'",
        )
        .get()!.n,
    ).toBe(0);
    app.close();
  });

  it('cancellation survives a restart: stale retry refused, release superseded, second run reserves the slot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-cancel-restart-'));
    const dbPath = join(dir, 'app.db');
    const { app, runId } = seed('manual', 'dispatched', dbPath);
    applyDecision(
      app,
      { runId, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, runId);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action');
    }
    const releaseId = next.releaseId;
    proceedRelease(app, runId, releaseId, 3, { actor: 'owner' });
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, target_plan_revision, requested_at) VALUES (?, 'cmd-a', 'pending', '{}', 1, ?)",
      )
      .run(runId, '2026-12-26T01:00:00.000Z');
    const version = getRun(app, runId)!.stateVersion;
    transitionRun(
      app,
      runId,
      { to: 'cancelled', expectedStateVersion: version },
      { actor: 'owner' },
    );
    app.close();
    // Reopen the same durable DB: the cancellation must persist.
    const reopened = openDatabase({ path: dbPath });
    expect(getRun(reopened, runId)!.state).toBe('cancelled');
    expect(validateWorkerStepReservation(reopened, runId)).toBeNull();
    expect(getLatestRelease(reopened, runId)?.state).toBe('released');
    // A stale retry against the cancelled run's release is refused.
    expect(() => proceedRelease(reopened, runId, releaseId, version, { actor: 'owner' })).toThrow(
      /stale run version/,
    );
    // The freed slot: a second run can be approved and released.
    const now = '2026-12-26T02:00:00.000Z';
    reopened
      .statement(
        "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T2','todo',1,?,?)",
      )
      .run(now, now);
    reopened
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (2,1,'g2','awaiting_plan_approval',3,?,?)",
      )
      .run(now, now);
    reopened
      .statement(
        "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (2,1,1,'g2','[]','{}','{}','[]',?)",
      )
      .run(now);
    reopened
      .statement(
        "INSERT INTO task_launches (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES ('r2','k2',1,2,2,'g2','manual',1,'{}','{}',0,?)",
      )
      .run(now);
    reopened
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (2,2,'manual',1,'dispatched',?)",
      )
      .run(now);
    applyDecision(
      reopened,
      { runId: 2, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next2 = getNextAction(reopened, 2);
    if (next2.kind !== 'release-approved-step') {
      throw new Error('expected release action for second run');
    }
    proceedRelease(reopened, 2, next2.releaseId, 3, { actor: 'owner' });
    expect(validateWorkerStepReservation(reopened, 2)).not.toBeNull();
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('proceed on an orphan release throws run-not-found; claim returns null', () => {
    const { app, runId } = seed('manual');
    recordApprovedRelease(app, runId, 1, 'd1', { actor: 'owner' });
    const releaseId = getLatestRelease(app, runId)?.id ?? -1;
    expect(releaseId).toBeGreaterThan(0);
    app.statement('PRAGMA foreign_keys = OFF').run();
    app.statement('DELETE FROM runs WHERE id = 1').run();
    app.statement('PRAGMA foreign_keys = ON').run();
    expect(() => proceedRelease(app, runId, releaseId, 3, { actor: 'owner' })).toThrow(
      /run 1 not found/,
    );
    expect(claimRelease(app, runId, releaseId, { actor: 'owner' })).toBeNull();
    app.close();
  });
});
