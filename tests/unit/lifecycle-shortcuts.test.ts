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
    expect(reconcileDrain(db, drain.id)?.status).toBe('reconciled');
    expect(confirmShutdown(db, drain.id)?.status).toBe('confirmed');
    expect(isDraining(db)).toBe(false);
    saveLastSafeScreen(db, 'owner', 'metrics');
    expect(getLastSafeScreen(db, 'owner')).toBe('metrics');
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
    expect(reconcileDrain(db, drain.id)?.status).toBe('reconciled');
    expect(confirmShutdown(db, drain.id)?.status).toBe('confirmed');
    expect(confirmShutdown(db, drain.id)?.status).toBe('confirmed');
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
