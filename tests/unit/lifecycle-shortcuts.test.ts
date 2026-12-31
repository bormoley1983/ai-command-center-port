import { describe, expect, it } from 'vitest';
import {
  handleShortcutKeyDown,
  isEditableTarget,
  matchShortcut,
} from '../../src/client/shortcuts.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  assertClaimsAllowed,
  collectActiveWork,
  confirmShutdown,
  createDrainRequest,
  getDrainRequest,
  getLastSafeScreen,
  reconcileDrain,
  isDraining,
  refreshDrainProof,
  releaseDrainGate,
  saveLastSafeScreen,
} from '../../src/server/lifecycle/store.js';

describe('D6c shortcuts', () => {
  it('binds only Alt+Shift+N/P and never Ctrl/Cmd or editable targets', () => {
    expect(
      matchShortcut({ key: 'n', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false }),
    ).toBe('create-task');
    expect(
      matchShortcut({ key: 'P', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false }),
    ).toBe('add-project');
    expect(
      matchShortcut({ key: 'n', altKey: false, shiftKey: true, ctrlKey: true, metaKey: false }),
    ).toBeNull();
    expect(isEditableTarget({ tagName: 'TEXTAREA', isContentEditable: false })).toBe(true);
    const calls: string[] = [];
    expect(
      handleShortcutKeyDown(
        {
          key: 'n',
          altKey: true,
          shiftKey: true,
          ctrlKey: false,
          metaKey: false,
          target: { tagName: 'INPUT', isContentEditable: false },
        },
        { 'create-task': () => calls.push('task'), 'add-project': () => calls.push('project') },
      ),
    ).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('D6c lifecycle store', () => {
  it('persists a drain, blocks claims, expires to uncertain, then confirms', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    const drain = createDrainRequest(db, {
      requestedBy: 'owner',
      reason: 'test',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(isDraining(db)).toBe(true);
    expect(() => assertClaimsAllowed(db)).toThrow(/drain/i);
    expect(collectActiveWork(db).activeRuns).toBe(0);
    const expired = refreshDrainProof(db, drain.id, new Date('2026-01-01T00:01:00.000Z'));
    expect(expired?.status).toBe('uncertain');
    expect(expired?.recoveryInstructions).toMatch(/Do not launch a replacement/);
    // Confirming directly from uncertain is refused; reconcile first.
    expect(() => confirmShutdown(db, drain.id)).toThrow(/reconcile active work first/);
    expect(reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
      'reconciled',
    );
    expect(confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:02.000Z'))?.status).toBe(
      'confirmed',
    );
    // Gate stays closed through confirmation until released.
    expect(isDraining(db)).toBe(true);
    expect(releaseDrainGate(db, drain.id, new Date('2026-01-01T00:00:03.000Z'))?.status).toBe(
      'released',
    );
    expect(isDraining(db)).toBe(false);
    saveLastSafeScreen(db, 'owner', 'metrics');
    expect(getLastSafeScreen(db, 'owner')).toBe('metrics');
    db.close();
  });
});

describe('D6c claim gates in production claim transactions', () => {
  it('blocks planning and worker correction claims while draining, reconciled, and until confirmed', async () => {
    const { claimPlanningIntent } = await import('../../src/server/launch/store.js');
    const { claimWorkerHandoff } = await import('../../src/server/worker/correction-handoff.js');
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    const now = new Date('2026-01-01T00:00:00.000Z');
    // No drain: planning claim on a missing intent returns null, not a throw.
    expect(claimPlanningIntent(db, 42, { actor: 'owner', now: () => now })).toBeNull();
    const drain = createDrainRequest(db, { requestedBy: 'owner', reason: 'test', now });
    expect(() => claimPlanningIntent(db, 42, { actor: 'owner', now: () => now })).toThrow(/drain/i);
    expect(() =>
      claimWorkerHandoff(
        db,
        1,
        {
          proposalId: 'p',
          proposalDigest: 'd',
          planRevisionId: 1,
          routeAlias: 'local',
          routeModel: 'local',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          expectedStateVersion: 1,
          expectedPlanRevisionId: 1,
        },
        { actor: 'owner', now: () => now },
      ),
    ).toThrow(/drain/i);
    // Reconciled is not enough: the gate stays closed until confirmed.
    expect(reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
      'reconciled',
    );
    expect(isDraining(db)).toBe(true);
    expect(() => claimPlanningIntent(db, 42, { actor: 'owner', now: () => now })).toThrow(/drain/i);
    expect(confirmShutdown(db, drain.id, now)?.status).toBe('confirmed');
    expect(isDraining(db)).toBe(true);
    expect(() => claimPlanningIntent(db, 42, { actor: 'owner', now: () => now })).toThrow(/drain/i);
    expect(releaseDrainGate(db, drain.id, now)?.status).toBe('released');
    expect(isDraining(db)).toBe(false);
    expect(claimPlanningIntent(db, 42, { actor: 'owner', now: () => now })).toBeNull();
    db.close();
  });

  it('refuses confirm when work starts between reconcile and confirm', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    const drain = createDrainRequest(db, {
      requestedBy: 'owner',
      reason: 'test',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
      'reconciled',
    );
    const projectId = Number(
      db
        .prepare(
          "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture','/tmp/fixture',0,'2026-01-01T00:00:00.000Z',1)",
        )
        .run().lastInsertRowid,
    );
    const cardId = Number(
      db
        .prepare(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        )
        .run(projectId).lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, ?, 'feature', 'executing', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run(cardId, projectId);
    expect(() => confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:02.000Z'))).toThrow(
      /active runs/,
    );
    db.prepare('DELETE FROM runs').run();
    expect(confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:03.000Z'))?.status).toBe(
      'confirmed',
    );
    expect(isDraining(db)).toBe(true);
    db.close();
  });
});

describe('D6c lifecycle store edges', () => {
  it('handles missing drains, reconcile and claim gate when idle', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    expect(getDrainRequest(db, 99)).toBeNull();
    expect(reconcileDrain(db, 99)).toBeNull();
    expect(confirmShutdown(db, 99)).toBeNull();
    expect(refreshDrainProof(db, 99)).toBeNull();
    expect(() => assertClaimsAllowed(db)).not.toThrow();
    const drain = createDrainRequest(db, {
      requestedBy: 'o',
      reason: 'r',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(refreshDrainProof(db, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
      'draining',
    );
    expect(reconcileDrain(db, drain.id, new Date('2026-01-01T00:00:02.000Z'))?.status).toBe(
      'reconciled',
    );
    expect(confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:03.000Z'))?.status).toBe(
      'confirmed',
    );
    expect(confirmShutdown(db, drain.id, new Date('2026-01-01T00:00:04.000Z'))?.status).toBe(
      'confirmed',
    );
    expect(getLastSafeScreen(db, 'nobody')).toBeNull();
    db.close();
  });
  it('covers shortcut guard branches', () => {
    expect(
      matchShortcut({ key: 'n', altKey: true, shiftKey: false, ctrlKey: false, metaKey: false }),
    ).toBeNull();
    expect(
      matchShortcut({ key: 'n', altKey: true, shiftKey: true, ctrlKey: false, metaKey: true }),
    ).toBeNull();
    expect(
      matchShortcut({ key: 'x', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false }),
    ).toBeNull();
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT', isContentEditable: false })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false })).toBe(false);
    let prevented = false;
    expect(
      handleShortcutKeyDown(
        {
          key: 'p',
          altKey: true,
          shiftKey: true,
          ctrlKey: false,
          metaKey: false,
          preventDefault: () => {
            prevented = true;
          },
        },
        { 'create-task': () => undefined, 'add-project': () => undefined },
      ),
    ).toBe(true);
    expect(prevented).toBe(true);
    expect(
      handleShortcutKeyDown(
        { key: 'z', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false },
        { 'create-task': () => undefined, 'add-project': () => undefined },
      ),
    ).toBe(false);
  });
});
