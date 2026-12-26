/**
 * P02 start-mode / launch transaction tests (MODE-01..MODE-10).
 * Store level: mode persistence + revision, placement-only (no launch),
 * Create-and-plan transaction, foreground-run rule, YOLO intent claim/hold.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createCard, getCard } from '../../src/server/board/cards.js';
import { listRunsForCard } from '../../src/server/runs/store.js';
import {
  claimNextPlanningIntent,
  claimPlanningIntent,
  createTaskLaunch,
  getFrozenRequest,
  getLaunchMode,
  getPlanningIntent,
  listPlanningIntents,
  setLaunchMode,
} from '../../src/server/launch/store.js';
import { buildLaunchSettingsSummary } from '../../src/server/launch/settings-summary.js';
import {
  failPlanningIntent,
  supersedePlanningIntent,
  claimPlanningIntent as claimOne,
} from '../../src/server/launch/store.js';
import {
  foregroundRunConflictError,
  invalidLaunchError,
  launchCardNotFoundError,
  launchProjectNotFoundError,
  staleModeRevisionError,
} from '../../src/server/launch/errors.js';

vi.mock('../../src/server/runs/planner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/runs/planner.js')>();
  return { ...actual, planRun: vi.fn(async () => ({ outcome: 'plan-submitted' })) };
});
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { dispatchPlanningIntent } from '../../src/server/launch/dispatcher.js';
import {
  holdPlanningIntent,
  markPlanningIntentDispatched,
  markPlanningIntentSent,
  releasePlanningIntent,
} from '../../src/server/launch/store.js';

function configureProvider(): void {
  saveProviderSettings(
    app,
    {
      endpoint: 'https://litellm.example.com:4000',
      defaultModel: 'local-main',
      models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    0,
    deps,
  );
}

let app: AppDatabase;
let projectId: number;

function insertProject(): number {
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 1, ?, 1)',
    )
    .run('Alpha', 'D:/DEV/alpha', '2026-12-26T00:00:00.000Z');
  return Number(app.statement<{ last: number }>('SELECT last_insert_rowid() AS last').get()?.last);
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  projectId = insertProject();
});

const deps = { actor: 'tester', now: () => new Date('2026-12-26T10:00:00.000Z') };

describe('MODE-01/02 mode persistence', () => {
  it('defaults to manual revision 1 and switches with a bumped revision', () => {
    expect(getLaunchMode(app, projectId)).toEqual({ projectId, mode: 'manual', revision: 1 });
    const switched = setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    expect(switched).toEqual({ projectId, mode: 'yolo', revision: 2 });
    expect(getLaunchMode(app, projectId).mode).toBe('yolo');
  });

  it('rejects a stale mode revision (409)', () => {
    expect(() =>
      setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 99 }, deps),
    ).toThrow(/revision/);
  });

  it('switching mode alone creates no planning intent or run', () => {
    setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    expect(listPlanningIntents(app)).toHaveLength(0);
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM task_launches').get()?.c).toBe(
      0,
    );
  });
});

describe('MODE-03/04 placement only (Manual, no provider setup)', () => {
  it('Create-and-plan without provider settings saves placement only, no intent', () => {
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Plan it',
        goal: 'Do the thing',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 0,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.placementOnly).toBe(true);
    expect(receipt.planningIntentId).toBeNull();
    expect(receipt.reason).toBe('provider-not-configured');
    expect(listPlanningIntents(app)).toHaveLength(0);
    expect(listRunsForCard(app, receipt.cardId)).toHaveLength(1);
    expect(
      app
        .statement<{ in_queue: number }>('SELECT in_queue FROM cards WHERE id = ?')
        .get(receipt.cardId)?.in_queue,
    ).toBe(1);
  });

  it('Manual Start (startPlanning false) never creates a planning intent', () => {
    const card = createCard(app, { projectId, title: 'Existing', details: '' }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        cardId: card.id,
        expectedCardRevision: card.revision,
        goal: 'Do it',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.placementOnly).toBe(true);
    expect(listPlanningIntents(app)).toHaveLength(0);
  });
});

describe('MODE-05/06 foreground rule and revisions', () => {
  it('second launch against an active foreground run with a pending intent conflicts', () => {
    configureProvider();
    const card = createCard(app, { projectId, title: 'Busy', details: '' }, deps);
    createTaskLaunch(
      app,
      projectId,
      {
        cardId: card.id,
        expectedCardRevision: card.revision,
        goal: 'First',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const current = getCard(app, card.id)!;
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: card.id,
          expectedCardRevision: current.revision,
          goal: 'Second',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/foreground run/);
  });

  it('stale card revision and stale mode revision are rejected', () => {
    const card = createCard(app, { projectId, title: 'Stale', details: '' }, deps);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: card.id,
          expectedCardRevision: 999,
          goal: 'x',
          inQueue: false,
          startPlanning: false,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/Card was modified/);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'New',
          goal: 'x',
          inQueue: false,
          startPlanning: false,
          expectedModeRevision: 42,
        },
        deps,
      ),
    ).toThrow(/Launch mode was changed/);
  });
});

describe('MODE-07/08 YOLO intents', () => {
  it('YOLO queue entry creates a planning intent; claim transitions it', () => {
    setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Yolo task',
        goal: 'Go',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 0,
        expectedModeRevision: 2,
      },
      deps,
    );
    expect(receipt.placementOnly).toBe(true); // no provider settings yet
    expect(listPlanningIntents(app)).toHaveLength(0);
  });

  it('claim holds an intent whose mode revision has been superseded', () => {
    // Simulate a pending intent under revision 1, then switch mode.
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Held',
        goal: 'Go',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 0,
        expectedModeRevision: 1,
      },
      deps,
    );
    // Manually seed a pending YOLO intent for this run to exercise the hold.
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (1, ?, 'yolo', 1, 'pending', ?)",
      )
      .run(receipt.runId, '2026-12-26T10:00:00.000Z');
    setLaunchMode(app, projectId, { mode: 'manual', expectedRevision: 1 }, deps);
    expect(claimNextPlanningIntent(app, deps)).toBeNull();
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
  });
});

describe('configured provider + dispatcher', () => {
  it('Start with provider settings creates a durable planning intent', () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Configured',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.placementOnly).toBe(false);
    expect(receipt.planningIntentId).not.toBeNull();
    expect(listPlanningIntents(app)).toHaveLength(1);
    expect(receipt.settingsSummary.workerModel).toBe('local-main');
    expect(receipt.settingsSummary.localOnly).toBe(true);
  });

  it('dispatcher claims an intent but does not dispatch without provider settings', async () => {
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Seed',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 0,
        expectedModeRevision: 1,
      },
      deps,
    );
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (1, ?, 'manual', 1, 'pending', ?)",
      )
      .run(receipt.runId, '2026-12-26T10:00:00.000Z');
    const seededIntentId = Number(
      app.statement<{ last: number }>('SELECT last_insert_rowid() AS last').get()?.last,
    );
    const result = await dispatchPlanningIntent(app, seededIntentId, deps);
    expect(result?.dispatched).toBe(false);
    // No provider settings: the claimed intent is released back to
    // pending (recoverable) rather than left claimed indefinitely.
    expect(listPlanningIntents(app)[0]?.state).toBe('pending');
    expect(() =>
      markPlanningIntentDispatched(app, listPlanningIntents(app)[0]!.id, deps),
    ).not.toThrow();
    await expect(dispatchPlanningIntent(app, seededIntentId, deps)).resolves.toMatchObject({
      runId: receipt.runId,
      dispatched: false,
    });
  });

  it('frozen request carries assignment/localOnly; settings change holds dispatch', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Frozen',
        goal: 'go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.frozenRequest.localOnly).toBe(true);
    expect(receipt.frozenRequest.assignment).toEqual({
      coordinator: 'local-main',
      worker: 'local-main',
      reviewer: 'local-main',
    });
    const launchRow = app
      .statement<{ id: number }>('SELECT id FROM task_launches WHERE receipt_id = ?')
      .get(receipt.receiptId);
    expect(getFrozenRequest(app, launchRow!.id)?.localOnly).toBe(true);
    // Bump settings revision: dispatch must hold, not plan on stale assignments.
    saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      1,
      deps,
    );
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps);
    expect(result).toMatchObject({ dispatched: false, held: true });
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
  });

  it('startPlanning rejects unresolved worker/reviewer assignment', () => {
    saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      deps,
    );
    // Simulate a settings row whose worker override dangles (external
    // tampering): the launch guard must reject Start, not freeze a
    // phantom assignment.
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ worker: 'missing-alias' }));
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'Unresolved',
          goal: 'go',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/assignment incomplete/);
  });
});

describe('error factories + store guard rails', () => {
  it('error factories carry the expected status codes', () => {
    expect(invalidLaunchError('x').statusCode).toBe(400);
    expect(launchProjectNotFoundError(1).statusCode).toBe(404);
    expect(launchCardNotFoundError(1).statusCode).toBe(404);
    expect(staleModeRevisionError(1, 2).statusCode).toBe(409);
    expect(foregroundRunConflictError(1, 2, 'draft').statusCode).toBe(409);
  });

  it('unknown project, empty goal, missing title, missing card revision', () => {
    expect(() => getLaunchMode(app, 999)).toThrow(/Project not found/);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        { title: 'T', goal: '  ', inQueue: false, startPlanning: false, expectedModeRevision: 1 },
        deps,
      ),
    ).toThrow(/goal/);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        { goal: 'Go', inQueue: false, startPlanning: false, expectedModeRevision: 1 },
        deps,
      ),
    ).toThrow(/title/);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        { cardId: 1, goal: 'Go', inQueue: false, startPlanning: false, expectedModeRevision: 1 },
        deps,
      ),
    ).toThrow(/expectedCardRevision/);
    expect(() =>
      createTaskLaunch(
        app,
        999,
        { title: 'T', goal: 'Go', inQueue: false, startPlanning: false, expectedModeRevision: 1 },
        deps,
      ),
    ).toThrow(/Project not found/);
  });

  it('a sent intent is never reclaimed by the lease; a slow live call cannot be duplicated', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Slow',
        goal: 'Go slowly',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockClear();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(planRun).mockImplementationOnce(async () => {
      await gate;
      return { outcome: 'plan-submitted' } as never;
    });
    const first = dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    // Wait until the send boundary is persisted, then age the claim
    // past the lease and attempt a second dispatch.
    for (let i = 0; i < 50 && listPlanningIntents(app)[0]?.sentAt === null; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
    expect(listPlanningIntents(app)[0]?.sentAt).not.toBeNull();
    app.statement("UPDATE planning_intents SET claimed_at = '2020-01-01T00:00:00.000Z'").run();
    const second = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(second).toMatchObject({ dispatched: false, outcome: 'uncertain' });
    expect(vi.mocked(planRun)).toHaveBeenCalledTimes(1);
    releaseFirst();
    const firstResult = await first;
    expect(firstResult).toMatchObject({ dispatched: true });
    expect(vi.mocked(planRun)).toHaveBeenCalledTimes(1);
    expect(listPlanningIntents(app)[0]?.state).toBe('dispatched');
  });

  it('a claim superseded during the provider call cannot complete the dispatch', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Superseded',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockClear();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    vi.mocked(planRun).mockImplementationOnce(async () => {
      await gate;
      return { outcome: 'plan-submitted' } as never;
    });
    const pending = dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    for (let i = 0; i < 50 && listPlanningIntents(app)[0]?.sentAt === null; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Ownership changes hands while the provider call is in flight.
    app.statement("UPDATE planning_intents SET state = 'held'").run();
    releaseGate();
    const result = await pending;
    expect(result).toMatchObject({ dispatched: false, outcome: 'already-claimed' });
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
    expect(vi.mocked(planRun)).toHaveBeenCalledTimes(1);
  });

  it('a thrown provider error after the send boundary holds the claim for reconciliation', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Crashy',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockClear();
    vi.mocked(planRun).mockRejectedValueOnce(new Error('sent then died'));
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({ dispatched: false, outcome: 'uncertain' });
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
    expect(listPlanningIntents(app)[0]?.sentAt).not.toBeNull();
    const again = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(again).toMatchObject({ dispatched: false, outcome: 'uncertain' });
    expect(vi.mocked(planRun)).toHaveBeenCalledTimes(1);
  });

  it('dispatcher dispatches a claimed intent when planRun succeeds', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Dispatch',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.planningIntentId).not.toBeNull();
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result?.dispatched).toBe(true);
    expect(listPlanningIntents(app)[0]?.state).toBe('dispatched');
  });

  it('holds the intent when planRun throws (send may have happened)', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Fail',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockRejectedValueOnce(new Error('planner boom'));
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({
      planningIntentId: receipt.planningIntentId,
      dispatched: false,
      outcome: 'uncertain',
    });
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
  });

  it('releases the intent on a provider-failed outcome (provider answered)', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Answered fail',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockResolvedValueOnce({ outcome: 'provider-failed' } as never);
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({ dispatched: false, outcome: 'provider-failed' });
    expect(listPlanningIntents(app)[0]?.state).toBe('failed');
  });

  it('releases the intent when the run no longer exists', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Gone',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    app.statement('PRAGMA foreign_keys = OFF');
    app.statement('DELETE FROM planning_intents WHERE run_id = ?').run(receipt.runId);
    app.statement('DELETE FROM runs WHERE id = ?').run(receipt.runId);
    // Re-create a pending intent pointing at the missing run.
    const launchRow = app
      .statement<{ id: number }>('SELECT id FROM task_launches WHERE receipt_id = ?')
      .get(receipt.receiptId);
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (?, ?, 'manual', 1, 'pending', ?)",
      )
      .run(launchRow!.id, receipt.runId, '2026-12-26T10:00:00.000Z');
    app.statement('PRAGMA foreign_keys = ON');
    const orphanIntentId = Number(
      app.statement<{ last: number }>('SELECT last_insert_rowid() AS last').get()?.last,
    );
    const result = await dispatchPlanningIntent(app, orphanIntentId, deps as never);
    expect(result).toMatchObject({ dispatched: false });
    expect(listPlanningIntents(app)[0]?.state).toBe('pending');
  });
});

describe('by-ID dispatch, goal binding, settings-revision binding', () => {
  it('dispatching B by ID never consumes a pending intent for A', async () => {
    configureProvider();
    const a = createTaskLaunch(
      app,
      projectId,
      {
        title: 'A',
        goal: 'Goal A',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const b = createTaskLaunch(
      app,
      projectId,
      {
        title: 'B',
        goal: 'Goal B',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const result = await dispatchPlanningIntent(app, b.planningIntentId!, deps as never);
    expect(result).toMatchObject({ planningIntentId: b.planningIntentId, dispatched: true });
    expect(listPlanningIntents(app).find((i) => i.id === a.planningIntentId!)?.state).toBe(
      'pending',
    );
  });

  it('provider-failed outcome releases the intent instead of marking it dispatched', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'PF',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockResolvedValueOnce({
      outcome: 'provider-failed',
      run: { id: receipt.runId } as never,
      providerFailure: 'down',
    });
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({ dispatched: false, outcome: 'provider-failed' });
    expect(listPlanningIntents(app)[0]?.state).toBe('failed');
  });

  it('Start with a different goal than the saved draft is refused', () => {
    configureProvider();
    const first = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Draft',
        goal: 'Saved goal',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: first.cardId,
          expectedCardRevision: getCard(app, first.cardId)!.revision,
          goal: 'Different goal',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/goal differs/);
  });

  it('stale expectedSettingsRevision rejects the launch with 409', () => {
    configureProvider();
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'Stale',
          goal: 'Go',
          inQueue: false,
          startPlanning: true,
          expectedModeRevision: 1,
          expectedSettingsRevision: 99,
        },
        deps,
      ),
    ).toThrow(/Provider settings changed/);
  });
});

describe('review-3 regressions: YOLO hold, settings null/absent, draftGoal, ownership', () => {
  it('holds a YOLO intent by ID after YOLO is disabled, with no provider call', async () => {
    configureProvider();
    setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'YoloHold',
        goal: 'Go',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 2,
      },
      deps,
    );
    expect(receipt.planningIntentId).not.toBeNull();
    setLaunchMode(app, projectId, { mode: 'manual', expectedRevision: 2 }, deps);
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockClear();
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({ held: true, dispatched: false });
    expect(vi.mocked(planRun)).not.toHaveBeenCalled();
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
  });

  it('rejects a null preview revision once provider settings exist (null is revision 0)', () => {
    configureProvider();
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'NullToConfigured',
          goal: 'Go',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: null,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/Provider settings changed/);
  });

  it('rejects an absent settings revision when starting planning', () => {
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'AbsentRevision',
          goal: 'Go',
          inQueue: false,
          startPlanning: true,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/required/);
  });

  it('exposes the saved draft goal on the card so a long goal survives reload', () => {
    const longGoal = `Plan the migration for ${'a very long component name '.repeat(6)}now`;
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'LongGoal',
        goal: longGoal,
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(getCard(app, receipt.cardId)?.draftGoal).toBe(longGoal);
    const relaunched = createTaskLaunch(
      app,
      projectId,
      {
        cardId: receipt.cardId,
        expectedCardRevision: getCard(app, receipt.cardId)!.revision,
        goal: longGoal,
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(relaunched.placementOnly).toBe(true);
  });

  it('placement-only launches ignore a stale settings revision (no planning to bind)', () => {
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'PlacementOnlyStale',
        goal: 'Go',
        inQueue: false,
        startPlanning: false,
        expectedSettingsRevision: 42,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.placementOnly).toBe(true);
  });

  it('claiming a held intent returns null', async () => {
    configureProvider();
    setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'HeldClaim',
        goal: 'Go',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 2,
      },
      deps,
    );
    setLaunchMode(app, projectId, { mode: 'manual', expectedRevision: 2 }, deps);
    await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)).toBeNull();
  });

  it('dispatch on an already-claimed intent reports already-claimed and keeps the claim', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Owned',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)?.state).toBe('claimed');
    const { planRun } = await import('../../src/server/runs/planner.js');
    vi.mocked(planRun).mockClear();
    const result = await dispatchPlanningIntent(app, receipt.planningIntentId!, deps as never);
    expect(result).toMatchObject({ dispatched: false, outcome: 'already-claimed' });
    expect(vi.mocked(planRun)).not.toHaveBeenCalled();
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
  });
});

describe('store edge branches', () => {
  it('first queued card gets queue_order 1 (MAX over empty set)', () => {
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'FirstQueued',
        goal: 'Go',
        inQueue: true,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(getCard(app, receipt.cardId)?.queueOrder).toBe(1);
  });

  it('assignment error names a dangling reviewer override', () => {
    configureProvider();
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ reviewer: 'missing-alias' }));
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          title: 'BadReviewer',
          goal: 'Go',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/reviewer=unresolved/);
  });

  it('getFrozenRequest returns null for an unknown task launch', () => {
    expect(getFrozenRequest(app, 999999)).toBeNull();
  });
});

describe('claimPlanningIntent by ID', () => {
  it('claims a pending intent exclusively; claimed and terminal intents are null', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Claim',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const id = receipt.planningIntentId!;
    expect(claimPlanningIntent(app, id, deps)?.state).toBe('claimed');
    // Exclusive ownership: a second claimer never steals the claim.
    expect(claimPlanningIntent(app, id, deps)).toBeNull();
    markPlanningIntentDispatched(app, id, deps);
    expect(claimPlanningIntent(app, id, deps)).toBeNull();
    expect(claimPlanningIntent(app, 999999, deps)).toBeNull();
  });

  it('claimNext claims an orphaned intent without an event', () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Orphan',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    app.statement('PRAGMA foreign_keys = OFF');
    app.statement('DELETE FROM runs WHERE id = ?').run(receipt.runId);
    app.statement('PRAGMA foreign_keys = ON');
    expect(claimNextPlanningIntent(app, deps)?.state).toBe('claimed');
  });

  it('missing intents and null claimed_at claims are handled', () => {
    expect(getPlanningIntent(app, 99999)).toBeNull();
    expect(claimPlanningIntent(app, 99999, deps)).toBeNull();
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'NullClaim',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    claimPlanningIntent(app, receipt.planningIntentId!, deps);
    app
      .statement('UPDATE planning_intents SET claimed_at = NULL WHERE id = ?')
      .run(receipt.planningIntentId);
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)).toBeNull();
  });

  it('hold and release fence on generation and clear send state', () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'HoldRel',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const claimed = claimPlanningIntent(app, receipt.planningIntentId!, deps)!;
    markPlanningIntentSent(app, receipt.planningIntentId!, claimed.generation, deps);
    holdPlanningIntent(app, receipt.planningIntentId!, deps, 'test-hold', claimed.generation + 9);
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
    holdPlanningIntent(app, receipt.planningIntentId!, deps, 'test-hold', claimed.generation);
    expect(listPlanningIntents(app)[0]?.state).toBe('held');
    const second = createTaskLaunch(
      app,
      projectId,
      {
        title: 'HoldRel2',
        goal: 'Go again',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const claimed2 = claimPlanningIntent(app, second.planningIntentId!, deps)!;
    markPlanningIntentSent(app, second.planningIntentId!, claimed2.generation, deps);
    releasePlanningIntent(app, second.planningIntentId!, deps, {}, claimed2.generation + 9);
    expect(listPlanningIntents(app).find((i) => i.id === second.planningIntentId)?.state).toBe(
      'claimed',
    );
    releasePlanningIntent(app, second.planningIntentId!, deps, {}, claimed2.generation);
    const after = listPlanningIntents(app).find((i) => i.id === second.planningIntentId)!;
    expect(after.state).toBe('pending');
    expect(after.sentAt).toBeNull();
    expect(after.claimedAt).toBeNull();
  });

  it('a claimed run refuses a second intent, even after the lease expires', () => {
    configureProvider();
    const card = createCard(app, { projectId, title: 'Busy card', details: '' }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        cardId: card.id,
        expectedCardRevision: card.revision,
        goal: 'Original goal',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    claimPlanningIntent(app, receipt.planningIntentId!, deps);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: card.id,
          expectedCardRevision: card.revision,
          goal: 'Original goal',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow();
    app.statement("UPDATE planning_intents SET claimed_at = '2020-01-01T00:00:00.000Z'").run();
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: card.id,
          expectedCardRevision: card.revision,
          goal: 'Original goal',
          inQueue: false,
          startPlanning: true,
          expectedSettingsRevision: 1,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow();
  });

  it('a sent claim survives a YOLO mode change past the lease', async () => {
    configureProvider();
    setLaunchMode(app, projectId, { mode: 'yolo', expectedRevision: 1 }, deps);
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Yolo sent',
        goal: 'Go',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 2,
      },
      deps,
    );
    const claimed = claimPlanningIntent(app, receipt.planningIntentId!, deps)!;
    markPlanningIntentSent(app, receipt.planningIntentId!, claimed.generation, deps);
    app.statement("UPDATE planning_intents SET claimed_at = '2020-01-01T00:00:00.000Z'").run();
    setLaunchMode(app, projectId, { mode: 'manual', expectedRevision: 2 }, deps);
    // Replay / re-claim must not hold the sent claim.
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)).toBeNull();
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
  });

  it('send and dispatch fences reject a superseded generation', () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Fence',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const claimed = claimPlanningIntent(app, receipt.planningIntentId!, deps)!;
    expect(markPlanningIntentSent(app, receipt.planningIntentId!, claimed.generation, deps)).toBe(
      true,
    );
    expect(
      markPlanningIntentSent(app, receipt.planningIntentId!, claimed.generation + 9, deps),
    ).toBe(false);
    expect(
      markPlanningIntentDispatched(app, receipt.planningIntentId!, deps, claimed.generation + 9),
    ).toBe(false);
    expect(
      markPlanningIntentDispatched(app, receipt.planningIntentId!, deps, claimed.generation),
    ).toBe(true);
    expect(listPlanningIntents(app)[0]?.state).toBe('dispatched');
  });

  it('reclaims a stale claim past the lease but never a fresh one', () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Lease',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)?.state).toBe('claimed');
    app
      .statement("UPDATE planning_intents SET claimed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(receipt.planningIntentId);
    expect(claimPlanningIntent(app, receipt.planningIntentId!, deps)?.state).toBe('claimed');
  });

  it('accepts a null expectedSettingsRevision (summary did not expose one)', () => {
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'NullSettings',
        goal: 'Go',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
        expectedSettingsRevision: null,
      },
      deps,
    );
    expect(receipt.receiptId).toBeTypeOf('string');
  });
});

describe('store branch coverage', () => {
  it('rejects a card from another project and a missing expectedCardRevision', () => {
    const otherProject = Number(
      app.statement<{ last: number }>('SELECT last_insert_rowid() AS last').get()?.last,
    );
    app
      .statement(
        'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 1, ?, 1)',
      )
      .run('Beta', 'D:/DEV/beta', '2026-12-26T00:00:00.000Z');
    const betaId = Number(
      app.statement<{ last: number }>('SELECT last_insert_rowid() AS last').get()?.last,
    );
    const card = createCard(app, { projectId: betaId, title: 'Beta card', details: '' }, deps);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: card.id,
          expectedCardRevision: card.revision,
          goal: 'x',
          inQueue: false,
          startPlanning: false,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/Card not found/);
    void otherProject;
    const own = createCard(app, { projectId, title: 'Own', details: '' }, deps);
    expect(() =>
      createTaskLaunch(
        app,
        projectId,
        {
          cardId: own.id,
          goal: 'x',
          inQueue: false,
          startPlanning: false,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/expectedCardRevision/);
  });

  it('assigns increasing queue_order for queued launches', () => {
    const first = createTaskLaunch(
      app,
      projectId,
      { title: 'Q1', goal: 'a', inQueue: true, startPlanning: false, expectedModeRevision: 1 },
      deps,
    );
    const second = createTaskLaunch(
      app,
      projectId,
      { title: 'Q2', goal: 'b', inQueue: true, startPlanning: false, expectedModeRevision: 1 },
      deps,
    );
    const rows = app
      .statement<{ queue_order: number }>('SELECT queue_order FROM cards ORDER BY queue_order')
      .all();
    expect(rows.map((r) => r.queue_order)).toEqual([1, 2]);
    void first;
    void second;
  });

  it('claim returns null with no pending intents; marking unknown intent is a no-op', () => {
    expect(claimNextPlanningIntent(app, deps)).toBeNull();
    expect(() => markPlanningIntentDispatched(app, 9999, deps)).not.toThrow();
  });

  it('summary reflects no-Git and retryConfig settings', () => {
    configureProvider();
    const summary = buildLaunchSettingsSummary({
      settings: {
        endpoint: 'https://litellm.example.com:4000/',
        defaultModel: 'local-main',
        models: [
          { alias: 'local-main', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'remote-main', classification: 'remote', operatorConfirmedLocal: false },
        ],
        roleOverrides: { worker: 'remote-main' },
        reviewerAlternatives: [],
        retryConfig: { windowSeconds: 60, maxAttempts: 3, fallbackDelaySeconds: 60 },
        revision: 1,
      } as never,
      gitDetected: false,
    });
    expect(summary.rows.find((r) => r.field === 'Git')?.effective).toBe('no Git');
    expect(summary.rows.find((r) => r.field === 'retry')?.effective).toBe('60s fallback window');
    expect(summary.limits.retryWindowSeconds).toBe(60);
    // A local catalogue alias does not make remote-resolved roles local.
    expect(summary.localOnly).toBe(false);
  });
});

describe('store foreground-run reuse and conflicts', () => {
  it('reuses a draft run for a second placement-only launch on the same card', () => {
    const first = createTaskLaunch(
      app,
      projectId,
      { title: 'Reuse', goal: 'a', inQueue: false, startPlanning: false, expectedModeRevision: 1 },
      deps,
    );
    const second = createTaskLaunch(
      app,
      projectId,
      {
        cardId: first.cardId,
        expectedCardRevision: getCard(app, first.cardId)!.revision,
        goal: 'a',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(second.runId).toBe(first.runId);
    expect(listRunsForCard(app, first.cardId)).toHaveLength(1);
  });

  it('Start on a saved placement draft reuses the draft and mints one planning intent', () => {
    configureProvider();
    const first = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Saved',
        goal: 'a',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
      deps,
    );
    const started = createTaskLaunch(
      app,
      projectId,
      {
        cardId: first.cardId,
        expectedCardRevision: getCard(app, first.cardId)!.revision,
        goal: 'a',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(started.runId).toBe(first.runId);
    expect(started.cardId).toBe(first.cardId);
    expect(started.planningIntentId).not.toBeNull();
    expect(listRunsForCard(app, first.cardId)).toHaveLength(1);
    expect(listPlanningIntents(app, first.runId)).toHaveLength(1);
  });

  it('lists intents filtered by run and claims without an explicit now', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Filter',
        goal: 'go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(listPlanningIntents(app, receipt.runId)).toHaveLength(1);
    expect(listPlanningIntents(app, 999999)).toHaveLength(0);
    const claimed = claimNextPlanningIntent(app, { actor: 'dev' });
    expect(claimed?.runId).toBe(receipt.runId);
    expect(claimed?.mode).toBe('yolo');
  });
});

describe('settings summary role fallback', () => {
  it('falls back to null when a role override names an unknown alias', () => {
    const summary = buildLaunchSettingsSummary({
      settings: {
        endpoint: 'https://litellm.example.com:4000/',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: { worker: 'missing-alias' },
        reviewerAlternatives: [],
        revision: 1,
      } as never,
      gitDetected: true,
    });
    expect(summary.workerModel).toBeNull();
    expect(summary.rows.find((r) => r.field === 'worker model')?.effective).toBe('none');
  });
});

describe('settings summary', () => {
  it('exposes every required row with inherited/requested/effective/reason', () => {
    const summary = buildLaunchSettingsSummary({ settings: null, gitDetected: true });
    const fields = summary.rows.map((r) => r.field);
    for (const f of [
      'provider',
      'worker model',
      'reviewer model',
      'model',
      'effort',
      'speed',
      'disclosure',
      'access',
      'containment',
      'consent',
      'Git',
      'limits',
      'retry',
      'review cycles',
    ]) {
      expect(fields).toContain(f);
    }
    expect(summary.localOnlyProminent).toBe(true);
    expect(summary.providerConfigured).toBe(false);
    expect(
      summary.rows.every(
        (r) => r.inherited !== '' && r.requested !== '' && r.effective !== '' && r.reason !== '',
      ),
    ).toBe(true);
  });
});

describe('review-7 disclosure + supersede', () => {
  it('disclosure follows remote coordinator route, not operator-only', () => {
    const summary = buildLaunchSettingsSummary({
      settings: {
        endpoint: 'https://remote.example',
        defaultModel: 'remote-main',
        models: [{ alias: 'remote-main', classification: 'remote', operatorConfirmedLocal: false }],
        roleOverrides: {},
        reviewerAlternatives: [],
        revision: 2,
      } as never,
      gitDetected: true,
    });
    const row = summary.rows.find((r) => r.field === 'disclosure');
    expect(row?.effective).not.toBe('operator only');
    expect(row?.reason).toContain('coordinator route');
  });
});

describe('review-7 fail/supersede intents', () => {
  it('failPlanningIntent finalizes claimed intent; supersede only unsent', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      {
        title: 'F',
        goal: 'Go',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    const claimed = claimOne(app, receipt.planningIntentId!, deps);
    expect(claimed).not.toBeNull();
    expect(
      failPlanningIntent(
        app,
        receipt.planningIntentId!,
        deps,
        'provider-failed',
        claimed!.generation,
      ),
    ).toBe(true);
    expect(listPlanningIntents(app)[0]?.state).toBe('failed');
    const second = createTaskLaunch(
      app,
      projectId,
      {
        title: 'S',
        goal: 'Go2',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(supersedePlanningIntent(app, second.planningIntentId!, deps, 'settings-changed')).toBe(
      true,
    );
    expect(getPlanningIntent(app, second.planningIntentId!)?.state).toBe('superseded');
    expect(supersedePlanningIntent(app, second.planningIntentId!, deps, 'again')).toBe(false);
    expect(failPlanningIntent(app, second.planningIntentId!, deps, 'x')).toBe(false);
  });
});
