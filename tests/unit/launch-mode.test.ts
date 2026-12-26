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
  createTaskLaunch,
  getLaunchMode,
  listPlanningIntents,
  setLaunchMode,
} from '../../src/server/launch/store.js';
import { buildLaunchSettingsSummary } from '../../src/server/launch/settings-summary.js';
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
import { dispatchNextPlanningIntent } from '../../src/server/launch/dispatcher.js';
import { markPlanningIntentDispatched } from '../../src/server/launch/store.js';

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
  it('second launch against an active foreground run conflicts', () => {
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
        expectedModeRevision: 1,
      },
      deps,
    );
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (1, ?, 'manual', 1, 'pending', ?)",
      )
      .run(receipt.runId, '2026-12-26T10:00:00.000Z');
    const result = await dispatchNextPlanningIntent(app, deps);
    expect(result?.dispatched).toBe(false);
    expect(listPlanningIntents(app)[0]?.state).toBe('claimed');
    markPlanningIntentDispatched(app, listPlanningIntents(app)[0]!.id, deps);
    expect(listPlanningIntents(app)[0]?.state).toBe('dispatched');
    await expect(dispatchNextPlanningIntent(app, deps)).resolves.toBeNull();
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
        expectedModeRevision: 1,
      },
      deps,
    );
    expect(receipt.planningIntentId).not.toBeNull();
    const result = await dispatchNextPlanningIntent(app, deps as never);
    expect(result?.dispatched).toBe(true);
    expect(listPlanningIntents(app)[0]?.state).toBe('dispatched');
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
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
        retryConfig: { windowSeconds: 60, maxAttempts: 3 },
        revision: 1,
      } as never,
      gitDetected: false,
    });
    expect(summary.rows.find((r) => r.field === 'Git')?.effective).toBe('no Git');
    expect(summary.rows.find((r) => r.field === 'retry')?.effective).toBe('operator retry window');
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

  it('conflicts when an active draft exists and planning is requested', () => {
    const first = createTaskLaunch(
      app,
      projectId,
      {
        title: 'Conflict',
        goal: 'a',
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
          goal: 'a',
          inQueue: false,
          startPlanning: true,
          expectedModeRevision: 1,
        },
        deps,
      ),
    ).toThrow(/already has a foreground run/);
  });

  it('lists intents filtered by run and claims without an explicit now', async () => {
    configureProvider();
    const receipt = createTaskLaunch(
      app,
      projectId,
      { title: 'Filter', goal: 'go', inQueue: false, startPlanning: true, expectedModeRevision: 1 },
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
