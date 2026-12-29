import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createCard } from '../../src/server/board/cards.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import {
  appendEntry,
  discardDraft,
  getDraft,
  listHistory,
  saveDraft,
} from '../../src/server/conversation/store.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());

function seed() {
  const root = mkdtempSync(join(tmpdir(), 'p08-'));
  const project = registerProject(app, { path: root, alias: 'p08' }, { actor: 'owner' });
  const other = registerProject(
    app,
    { path: mkdtempSync(join(tmpdir(), 'p08-other-')), alias: 'other' },
    { actor: 'owner' },
  );
  const card = createCard(app, { projectId: project.id, title: 'Task' }, { actor: 'owner' });
  return { project, other, card };
}

describe('conversation store', () => {
  it('appends entries once per client intent and pages by sequence', () => {
    const { project, card } = seed();
    const first = appendEntry(
      app,
      { projectId: project.id, cardId: card.id, kind: 'user', body: 'hello', clientIntent: 'k1' },
      { actor: 'owner' },
    );
    const replay = appendEntry(
      app,
      { projectId: project.id, cardId: card.id, kind: 'user', body: 'hello', clientIntent: 'k1' },
      { actor: 'owner' },
    );
    expect(replay.duplicate).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    appendEntry(
      app,
      { projectId: project.id, cardId: card.id, kind: 'agent', body: 'hi', clientIntent: 'k2' },
      { actor: 'owner' },
    );
    const page = listHistory(app, { projectId: project.id, cardId: card.id, limit: 1 });
    expect(page.entries.map((e) => e.seq)).toEqual([2]);
    expect(page.hasMore).toBe(true);
    expect(page.nextBeforeSeq).toBe(2);
    const older = listHistory(app, {
      projectId: project.id,
      cardId: card.id,
      limit: 1,
      beforeSeq: page.nextBeforeSeq ?? undefined,
    });
    expect(older.entries.map((e) => e.seq)).toEqual([1]);
    expect(older.hasMore).toBe(false);
  });

  it('rejects a card/project mismatch as unavailable without leaking', () => {
    const { project, other, card } = seed();
    expect(() => listHistory(app, { projectId: other.id, cardId: card.id })).toThrowError(
      /not found/i,
    );
    expect(() =>
      appendEntry(
        app,
        { projectId: other.id, cardId: card.id, kind: 'user', body: 'x', clientIntent: 'z' },
        { actor: 'owner' },
      ),
    ).toThrowError(/not found/i);
    expect(() =>
      appendEntry(
        app,
        { projectId: project.id, cardId: card.id, kind: 'user', body: '', clientIntent: 'z' },
        { actor: 'owner' },
      ),
    ).toThrowError(/empty/i);
  });

  it('keeps one draft per user/project/card/purpose with revision conflicts', () => {
    const { project, card } = seed();
    const saved = saveDraft(
      app,
      {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
        body: 'draft',
        expectedRevision: 0,
      },
      { actor: 'owner' },
    );
    expect(saved.revision).toBe(1);
    expect(
      getDraft(app, { user: 'owner', projectId: project.id, cardId: card.id, purpose: 'follow-up' })
        ?.body,
    ).toBe('draft');
    expect(
      getDraft(app, {
        user: 'other-user',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
      }),
    ).toBeNull();
    expect(() =>
      saveDraft(
        app,
        {
          user: 'owner',
          projectId: project.id,
          cardId: card.id,
          purpose: 'follow-up',
          body: 'stale',
          expectedRevision: 0,
        },
        { actor: 'owner' },
      ),
    ).toThrowError(/conflict|revision/i);
    const updated = saveDraft(
      app,
      {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
        body: 'newer',
        expectedRevision: 1,
      },
      { actor: 'owner' },
    );
    expect(updated.revision).toBe(2);
    expect(
      discardDraft(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
      }),
    ).toBe(true);
    expect(
      getDraft(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
      }),
    ).toBeNull();
  });

  it('rejects invalid kinds, purposes and intents', () => {
    const { project, card } = seed();
    expect(() =>
      appendEntry(
        app,
        { projectId: project.id, cardId: card.id, kind: 'nope', body: 'x', clientIntent: 'k' },
        { actor: 'owner' },
      ),
    ).toThrowError(/Unknown entry kind/);
    expect(() =>
      appendEntry(
        app,
        { projectId: project.id, cardId: card.id, kind: 'user', body: 'x', clientIntent: '' },
        { actor: 'owner' },
      ),
    ).toThrowError(/Client intent/);
    expect(() =>
      getDraft(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'Bad Purpose',
      }),
    ).toThrowError(/purpose/);
    expect(() =>
      saveDraft(
        app,
        {
          user: 'owner',
          projectId: project.id,
          cardId: card.id,
          purpose: 'follow-up',
          body: 'x'.repeat(20001),
          expectedRevision: 0,
        },
        { actor: 'owner' },
      ),
    ).toThrowError(/at most 20000/);
    expect(
      discardDraft(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
      }),
    ).toBe(false);
  });

  it('replay with a changed payload returns the original stored entry', () => {
    const { project, card } = seed();
    const first = appendEntry(
      app,
      {
        projectId: project.id,
        cardId: card.id,
        kind: 'user',
        body: 'original',
        clientIntent: 'replay-1',
      },
      { actor: 'owner' },
    );
    const replay = appendEntry(
      app,
      {
        projectId: project.id,
        cardId: card.id,
        kind: 'agent',
        body: 'CHANGED',
        clientIntent: 'replay-1',
      },
      { actor: 'owner' },
    );
    expect(replay.duplicate).toBe(true);
    expect(replay.entry).toEqual(first.entry);
    expect(replay.entry.kind).toBe('user');
    expect(replay.entry.body).toBe('original');
  });
});
