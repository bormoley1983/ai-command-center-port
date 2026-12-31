import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { createCard, updateCard } from '../../src/server/board/cards.js';
import { startAttempt, finishAttempt } from '../../src/server/board/attempts.js';
import { appendEntry } from '../../src/server/conversation/store.js';
import {
  archiveCard,
  archiveStats,
  getArchiveSettings,
  previewAutoArchive,
  restoreCard,
  searchArchive,
  updateArchiveSettings,
} from '../../src/server/archive/store.js';

const NOW = (): Date => new Date('2026-12-15T00:00:00.000Z');
const DEPS = { actor: 'owner', now: NOW };
let app: AppDatabase;
let root: string;
let seq = 0;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-archive-'));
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
describe('D6a archive', () => {
  it('defaults auto-archive off; enabling requires days', () => {
    const p = project();
    expect(getArchiveSettings(app, p)).toEqual({
      projectId: p,
      autoArchiveEnabled: false,
      autoAfterDays: null,
      revision: 1,
    });
    expect(() =>
      updateArchiveSettings(app, p, { autoArchiveEnabled: true, expectedRevision: 1 }, DEPS),
    ).toThrow(/autoAfterDays/);
    expect(
      updateArchiveSettings(
        app,
        p,
        { autoArchiveEnabled: true, autoAfterDays: 30, expectedRevision: 1 },
        DEPS,
      ).autoAfterDays,
    ).toBe(30);
  });
  it('archives only done cards, preserves attempts/conversation, restores once with suppression', () => {
    const p = project();
    const id = doneCard(p);
    const a = startAttempt(app, id, DEPS);
    finishAttempt(app, a.id, { status: 'succeeded', resultSummary: 'ok' }, DEPS);
    appendEntry(
      app,
      {
        projectId: p,
        cardId: id,
        kind: 'agent',
        body: 'unique reply token zebra-42',
        clientIntent: 'c1',
      },
      DEPS,
    );
    expect(() => archiveCard(app, id, 2, DEPS)).toThrow(/modified since it was read/);
    const arch = archiveCard(app, id, 3, DEPS);
    expect(arch.archiveRevision).toBe(4);
    expect(arch.revision).toBe(4);
    expect(arch.attemptCount).toBe(1);
    expect(() => archiveCard(app, id, 4, DEPS)).toThrow(/already archived/);
    const hit = searchArchive(app, { projectId: p, query: 'zebra-42' });
    expect(hit.hits).toHaveLength(1);
    expect(hit.hits[0]).toMatchObject({ matchedIn: 'conversation', turnSeq: 1 });
    expect(searchArchive(app, { query: 'ZEBRA-42' }).hits).toHaveLength(1);
    const restored = restoreCard(
      app,
      id,
      { expectedRevision: 4, archiveRevision: 4, proposedArea: 'reopened' },
      DEPS,
    );
    expect(restored).toMatchObject({ restored: true, status: 'open', area: 'reopened' });
    expect(() => restoreCard(app, id, { expectedRevision: 4, archiveRevision: 4 }, DEPS)).toThrow(
      /not currently archived/,
    );
    expect(searchArchive(app, { query: 'zebra-42' }).hits).toHaveLength(0);
  });
  it('auto preview respects threshold and archived exclusion', () => {
    const p = project();
    const id = doneCard(p);
    app.statement("UPDATE cards SET updated_at='2026-11-01T00:00:00.000Z' WHERE id=?").run(id);
    expect(previewAutoArchive(app, p, 30).items.map((i) => i.cardId)).toContain(id);
    expect(previewAutoArchive(app, p, 999).items).toHaveLength(0);
    archiveCard(app, id, 3, DEPS);
    expect(previewAutoArchive(app, p, 30).items).toHaveLength(0);
  });
  it('search rejects empty/too many terms and stale cursors', () => {
    expect(() => searchArchive(app, { query: '  ' })).toThrow(/non-empty/);
    expect(() => searchArchive(app, { query: 'a b c d e f' })).toThrow(/at most 5/);
    expect(() => searchArchive(app, { query: 'x', cursor: 'bogus' })).toThrow(/stale/);
  });
});

describe('D6a archive branches', () => {
  it('validates settings, archive eligibility and restore bindings', () => {
    const p = project();
    expect(() =>
      updateArchiveSettings(app, p, { autoAfterDays: 0, expectedRevision: 1 }, DEPS),
    ).toThrow(/positive/);
    expect(() =>
      updateArchiveSettings(app, p, { autoAfterDays: 10, expectedRevision: 99 }, DEPS),
    ).toThrow(/modified since/);
    expect(() =>
      updateArchiveSettings(app, 9999, { autoAfterDays: 10, expectedRevision: 1 }, DEPS),
    ).toThrow(/not found/i);
    const c = createCard(app, { projectId: p, title: 'Open card' }, DEPS);
    expect(() => archiveCard(app, c.id, 1, DEPS)).toThrow(/not done/);
    expect(() => archiveCard(app, 9999, 1, DEPS)).toThrow(/not found/i);
    app
      .statement('INSERT INTO retention_holds(project_id,surface,actor,created_at) VALUES(?,?,?,?)')
      .run(p, 'history', 'owner', '2026-12-15T00:00:00.000Z');
    const id = doneCard(p);
    expect(() => archiveCard(app, id, 3, DEPS)).toThrow(/retention hold/);
    app.statement('UPDATE retention_holds SET released_at=?').run('2026-12-15T00:00:00.000Z');
    archiveCard(app, id, 3, DEPS);
    expect(() => restoreCard(app, id, { expectedRevision: 4, archiveRevision: 99 }, DEPS)).toThrow(
      /Archive revision mismatch/,
    );
    expect(() => restoreCard(app, id, { expectedRevision: 99, archiveRevision: 4 }, DEPS)).toThrow(
      /modified since/,
    );
    expect(() => restoreCard(app, 9999, { expectedRevision: 1, archiveRevision: 1 }, DEPS)).toThrow(
      /not found/i,
    );
    expect(() => previewAutoArchive(app, p)).toThrow(/requires a positive days/);
    expect(() => searchArchive(app, { projectId: 9999, query: 'x' })).toThrow(/not found/i);
  });
  it('searches title/details, paginates with cursors and reports stats', () => {
    const p = project();
    const a = doneCard(p, 'Alpha title');
    const b = doneCard(p, 'Beta title');
    archiveCard(app, a, 3, DEPS);
    archiveCard(app, b, 3, DEPS);
    const page1 = searchArchive(app, { query: 'title', limit: 1 });
    expect(page1.hits).toHaveLength(1);
    expect(page1.total).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = searchArchive(app, { query: 'title', limit: 1, cursor: page1.nextCursor! });
    expect(page2.hits).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect(() => searchArchive(app, { query: 'title', limit: 51 })).toThrow(/between 1 and 50/);
    expect(searchArchive(app, { query: 'old brief' }).hits[0]?.matchedIn).toBe('details');
    expect(searchArchive(app, { query: 'zzz-no-match' }).hits).toHaveLength(0);
    expect(() => searchArchive(app, { query: 'x'.repeat(201) })).toThrow(/at most 200/);
    expect(archiveStats(app)).toEqual({
      totalArchived: 2,
      byProject: [{ projectId: p, count: 2 }],
    });
    expect(() => getArchiveSettings(app, 9999)).toThrow(/not found/i);
  });
  it('queued done card cannot archive and enabling with stored days works', () => {
    const p = project();
    const id = doneCard(p);
    app.statement('UPDATE cards SET in_queue=1 WHERE id=?').run(id);
    expect(() => archiveCard(app, id, 3, DEPS)).toThrow(/queued/);
    updateArchiveSettings(app, p, { autoAfterDays: 7, expectedRevision: 1 }, DEPS);
    expect(
      updateArchiveSettings(app, p, { autoArchiveEnabled: true, expectedRevision: 2 }, DEPS)
        .autoArchiveEnabled,
    ).toBe(true);
  });
});
