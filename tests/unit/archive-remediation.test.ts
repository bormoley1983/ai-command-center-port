import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { createCard, listCards, updateCard } from '../../src/server/board/cards.js';
import { startAttempt } from '../../src/server/board/attempts.js';
import { getDesk } from '../../src/server/board/projection.js';
import {
  archiveCard,
  previewAutoArchive,
  restoreCard,
  runAutoArchive,
  searchArchive,
  updateArchiveSettings,
} from '../../src/server/archive/store.js';
import { appendEntry } from '../../src/server/conversation/store.js';
import {
  placeRetentionHold,
  previewRetentionSurfaces,
  removeRetentionSurfaces,
} from '../../src/server/retention/surfaces.js';

const NOW = (): Date => new Date('2026-12-15T00:00:00.000Z');
const LATER = (): Date => new Date('2027-01-20T00:00:00.000Z');
const MUCH_LATER = (): Date => new Date('2027-03-05T00:00:00.000Z');
const DEPS = { actor: 'owner', now: NOW };
let app: AppDatabase;
let root: string;
let seq = 0;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-archive-rem-'));
  seq = 0;
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});
function project(): number {
  seq += 1;
  const dir = join(root, `p${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `p-${seq}` }, DEPS).id;
}
function doneCard(projectId: number, title = 'Finished work'): number {
  const c = createCard(app, { projectId, title, details: 'old brief' }, DEPS);
  updateCard(app, c.id, { status: 'in_progress', expectedRevision: 1 }, DEPS);
  updateCard(app, c.id, { status: 'done', expectedRevision: 2 }, DEPS);
  return c.id;
}
function deskIds(projectId: number): number[] {
  return getDesk(app, { projectId, actor: 'owner' }).items.map((i) => i.cardId);
}

describe('D6a remediation: visibility and mutation guards', () => {
  it('hides archived cards from list and desk, blocks stale edits and attempts, shows again after restore', () => {
    const p = project();
    const id = doneCard(p);
    archiveCard(app, id, 3, DEPS);
    expect(listCards(app, p).map((c) => c.id)).not.toContain(id);
    expect(deskIds(p)).not.toContain(id);
    expect(() => updateCard(app, id, { title: 'stale edit', expectedRevision: 3 }, DEPS)).toThrow(
      /modified since|archived/,
    );
    expect(() => updateCard(app, id, { title: 'stale edit', expectedRevision: 4 }, DEPS)).toThrow(
      /archived/,
    );
    expect(() => startAttempt(app, id, DEPS)).toThrow(/archived/);
    const restored = restoreCard(app, id, { expectedRevision: 4, archiveRevision: 4 }, DEPS);
    expect(restored.status).toBe('open');
    expect(listCards(app, p).map((c) => c.id)).toContain(id);
    expect(deskIds(p)).toContain(id);
  });

  it('R2 preview token goes stale when an archived card is restored', () => {
    const p = project();
    const id = doneCard(p);
    appendEntry(
      app,
      { projectId: p, cardId: id, kind: 'agent', body: 'keep me', clientIntent: 'x1' },
      DEPS,
    );
    archiveCard(app, id, 3, DEPS);
    const preview = previewRetentionSurfaces(app, p, NOW);
    restoreCard(app, id, { expectedRevision: 4, archiveRevision: 4 }, DEPS);
    expect(() =>
      removeRetentionSurfaces(app, p, preview.token, { actor: 'owner', now: NOW }),
    ).toThrow(/stale/);
    expect(
      app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM conversation_entries').get()?.c,
    ).toBe(1);
    const fresh = previewRetentionSurfaces(app, p, NOW);
    const removed = removeRetentionSurfaces(app, p, fresh.token, { actor: 'owner', now: NOW });
    expect(removed.removed.conversation_entries).toBe(1);
  });
});

describe('D6a remediation: cycles, eligibility, auto batch', () => {
  it('supports two archive/restore cycles and rejects old archive revisions', () => {
    const p = project();
    const id = doneCard(p);
    const first = archiveCard(app, id, 3, DEPS);
    expect(first.archiveRevision).toBe(4);
    restoreCard(
      app,
      id,
      { expectedRevision: 4, archiveRevision: 4 },
      { actor: 'owner', now: LATER },
    );
    // suppression runs from restore time (30d default); complete again first, then still blocked
    updateCard(
      app,
      id,
      { status: 'in_progress', expectedRevision: 5 },
      { actor: 'owner', now: LATER },
    );
    updateCard(app, id, { status: 'done', expectedRevision: 6 }, { actor: 'owner', now: LATER });
    expect(() => archiveCard(app, id, 7, { actor: 'owner', now: LATER })).toThrow(/suppression/);
    const second = archiveCard(app, id, 7, { actor: 'owner', now: MUCH_LATER });
    expect(second.archiveRevision).toBe(8);
    expect(() =>
      restoreCard(
        app,
        id,
        { expectedRevision: 8, archiveRevision: 4 },
        { actor: 'owner', now: MUCH_LATER },
      ),
    ).toThrow(/Archive revision mismatch/);
    restoreCard(
      app,
      id,
      { expectedRevision: 8, archiveRevision: 8 },
      { actor: 'owner', now: MUCH_LATER },
    );
    expect(() =>
      restoreCard(
        app,
        id,
        { expectedRevision: 9, archiveRevision: 8 },
        { actor: 'owner', now: MUCH_LATER },
      ),
    ).toThrow(/not currently archived/);
  });

  it('blocks archive and preview on running attempts and pending queued input', () => {
    const p = project();
    const id = doneCard(p);
    startAttempt(app, id, DEPS);
    expect(() => archiveCard(app, id, 3, DEPS)).toThrow(/running attempt/);
    expect(previewAutoArchive(app, p, 1, DEPS).items).toHaveLength(0);
    app
      .statement(
        "INSERT INTO conversation_queued_messages(user,card_id,project_id,seq,body,delivery_kind,status,client_intent,created_at) VALUES('owner',?,?,1,'pending','queued','uncertain','q1',?)",
      )
      .run(id, p, '2026-12-15T00:00:00.000Z');
    expect(previewAutoArchive(app, p, 1, DEPS).items).toHaveLength(0);
  });

  it('hold arriving between preview and commit blocks archive', () => {
    const p = project();
    const id = doneCard(p);
    app.statement("UPDATE cards SET updated_at='2026-11-01T00:00:00.000Z' WHERE id=?").run(id);
    expect(previewAutoArchive(app, p, 30, DEPS).items).toHaveLength(1);
    placeRetentionHold(app, p, 'conversation_entries', DEPS);
    expect(() => archiveCard(app, id, 3, DEPS)).toThrow(/retention hold/);
  });

  it('settings reject clearing days while enabled; auto-run is disabled-safe and batches at 50', () => {
    const p = project();
    expect(() => runAutoArchive(app, p, DEPS)).toThrow(/not enabled/);
    updateArchiveSettings(
      app,
      p,
      { autoArchiveEnabled: true, autoAfterDays: 30, expectedRevision: 1 },
      DEPS,
    );
    expect(() =>
      updateArchiveSettings(app, p, { autoAfterDays: null, expectedRevision: 2 }, DEPS),
    ).toThrow(/autoAfterDays/);
    for (let i = 0; i < 51; i += 1) {
      const id = doneCard(p, `bulk ${String(i)}`);
      app.statement("UPDATE cards SET updated_at='2026-11-01T00:00:00.000Z' WHERE id=?").run(id);
    }
    const run = runAutoArchive(app, p, DEPS);
    expect(run).toMatchObject({ archived: 50, eligible: 51 });
    expect(searchArchive(app, { projectId: p, query: 'bulk', limit: 50 }).total).toBe(50);
  });

  it('exact threshold date is eligible', () => {
    const p = project();
    const id = doneCard(p);
    app.statement("UPDATE cards SET updated_at='2026-11-15T00:00:00.000Z' WHERE id=?").run(id);
    expect(previewAutoArchive(app, p, 30, DEPS).items.map((i) => i.cardId)).toContain(id);
  });
});
