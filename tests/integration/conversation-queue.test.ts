import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createCard } from '../../src/server/board/cards.js';
import { startAttempt, finishAttempt } from '../../src/server/board/attempts.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { listHistory, saveDraft, getDraft } from '../../src/server/conversation/store.js';
import {
  enqueueMessage,
  listQueuedMessages,
  claimNextQueuedMessage,
  deliverClaimedMessage,
  withdrawQueuedMessage,
  markQueuedMessageUncertain,
  reclaimUncertainMessage,
} from '../../src/server/conversation/queue.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());
function seed() {
  const project = registerProject(
    app,
    { path: mkdtempSync(join(tmpdir(), 'q-')), alias: 'q' },
    { actor: 'owner' },
  );
  const other = registerProject(
    app,
    { path: mkdtempSync(join(tmpdir(), 'q2-')), alias: 'q2' },
    { actor: 'owner' },
  );
  const card = createCard(app, { projectId: project.id, title: 'Task' }, { actor: 'owner' });
  return { project, other, card };
}
const enq = (
  projectId: number,
  cardId: number,
  body: string,
  clientIntent: string,
  extra: object = {},
) =>
  enqueueMessage(
    app,
    { user: 'owner', projectId, cardId, body, clientIntent, ...extra },
    { actor: 'owner' },
  );

describe('queued messages', () => {
  it('queues in order, idempotent replay, cross-project hidden, delivers exactly once in order', () => {
    const { project, other, card } = seed();
    startAttempt(app, card.id, { actor: 'owner' });
    const a = enq(project.id, card.id, 'first', 'i1');
    const b = enq(project.id, card.id, 'second', 'i2');
    expect(enq(project.id, card.id, 'CHANGED', 'i1')).toEqual(a);
    expect(a.status).toBe('queued');
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(() => enq(other.id, card.id, 'x', 'i3')).toThrowError(/not found/i);
    expect(
      listQueuedMessages(app, { user: 'other', projectId: project.id, cardId: card.id }),
    ).toEqual([]);
    const c1 = claimNextQueuedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id },
      { actor: 'owner' },
    );
    expect(c1?.id).toBe(a.id);
    expect(delist(c1!)).toBe(true);
    const c2 = claimNextQueuedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id },
      { actor: 'owner' },
    );
    expect(c2?.id).toBe(b.id);
    deliverClaimedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id, messageId: b.id },
      { actor: 'owner' },
    );
    expect(
      listHistory(app, { projectId: project.id, cardId: card.id }).entries.map((e) => e.body),
    ).toEqual(['first', 'second']);
    expect(
      listQueuedMessages(app, { user: 'owner', projectId: project.id, cardId: card.id }),
    ).toEqual([]);
  });
  function delist(c: ReturnType<typeof claimNextQueuedMessage> & object): boolean {
    return (
      deliverClaimedMessage(
        app,
        { user: 'owner', projectId: c!.projectId, cardId: c!.cardId, messageId: c!.id },
        { actor: 'owner' },
      ).status === 'delivered'
    );
  }
  it('withdraw only before claim; claimed withdrawal rejected and delivery still once', () => {
    const { project, card } = seed();
    const a = enq(project.id, card.id, 'keep', 'w1');
    const b = enq(project.id, card.id, 'drop', 'w2');
    expect(
      withdrawQueuedMessage(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        messageId: b.id,
      }).status,
    ).toBe('withdrawn');
    claimNextQueuedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id },
      { actor: 'owner' },
    );
    expect(() =>
      withdrawQueuedMessage(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        messageId: a.id,
      }),
    ).toThrowError(/409|claimed/i);
    deliverClaimedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id, messageId: a.id },
      { actor: 'owner' },
    );
    expect(listHistory(app, { projectId: project.id, cardId: card.id }).entries).toHaveLength(1);
  });
  it('enqueue clears only exact draft; newer draft preserved; uncertain reclaim does not duplicate', () => {
    const { project, card } = seed();
    saveDraft(
      app,
      {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
        body: 'draft1',
        expectedRevision: 0,
      },
      { actor: 'owner' },
    );
    saveDraft(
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
    const m = enq(project.id, card.id, 'draft1', 'd1', {
      purpose: 'follow-up',
      expectedDraftRevision: 2,
    });
    expect(m.status).toBe('queued');
    expect(
      getDraft(app, { user: 'owner', projectId: project.id, cardId: card.id, purpose: 'follow-up' })
        ?.body,
    ).toBe('newer');
    expect(() =>
      enq(project.id, card.id, 'x', 'd2', { purpose: 'follow-up', expectedDraftRevision: 99 }),
    ).toThrowError(/revision/i);
    claimNextQueuedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id },
      { actor: 'owner' },
    );
    markQueuedMessageUncertain(app, {
      user: 'owner',
      projectId: project.id,
      cardId: card.id,
      messageId: m.id,
    });
    expect(
      reclaimUncertainMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
        { actor: 'owner' },
      ).status,
    ).toBe('claimed');
    deliverClaimedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
      { actor: 'owner' },
    );
    deliverClaimedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
      { actor: 'owner' },
    );
    expect(listHistory(app, { projectId: project.id, cardId: card.id }).entries).toHaveLength(1);
  });
  it('idle task: claim still possible only after enqueue; empty claim returns null; bad body rejected', () => {
    const { project, card } = seed();
    expect(
      claimNextQueuedMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id },
        { actor: 'owner' },
      ),
    ).toBeNull();
    expect(() => enq(project.id, card.id, '   ', 'bad')).toThrowError(/empty/i);
  });
  it('attempt finish does not auto-deliver; queue survives attempt lifecycle', () => {
    const { project, card } = seed();
    const att = startAttempt(app, card.id, { actor: 'owner' });
    const m = enq(project.id, card.id, 'while busy', 'fb1');
    finishAttempt(app, att.id, { status: 'succeeded' }, { actor: 'owner' });
    expect(listHistory(app, { projectId: project.id, cardId: card.id }).entries).toHaveLength(0);
    expect(
      listQueuedMessages(app, { user: 'owner', projectId: project.id, cardId: card.id })[0]?.id,
    ).toBe(m.id);
  });
});
describe('queued message state guards', () => {
  it('rejects invalid transitions and non-queued delivery kinds', () => {
    const { project, card } = seed();
    const m = enq(project.id, card.id, 'guarded', 'g1');
    expect(() =>
      deliverClaimedMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
        { actor: 'owner' },
      ),
    ).toThrowError(/queued/i);
    expect(() =>
      markQueuedMessageUncertain(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        messageId: m.id,
      }),
    ).toThrowError(/queued/i);
    expect(() =>
      reclaimUncertainMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
        { actor: 'owner' },
      ),
    ).toThrowError(/queued/i);
    expect(() =>
      enqueueMessage(
        app,
        {
          user: 'owner',
          projectId: project.id,
          cardId: card.id,
          body: 'ans',
          clientIntent: 'g2',
          deliveryKind: 'answer',
        },
        { actor: 'owner' },
      ),
    ).toThrowError(/question route/i);
    expect(() =>
      enqueueMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id, body: 'x', clientIntent: '' },
        { actor: 'owner' },
      ),
    ).toThrowError(/intent/i);
    expect(() =>
      enqueueMessage(
        app,
        {
          user: 'owner',
          projectId: project.id,
          cardId: card.id,
          body: 'x'.repeat(20001),
          clientIntent: 'g3',
        },
        { actor: 'owner' },
      ),
    ).toThrowError(/20000/i);
    saveDraft(
      app,
      {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
        body: 'keep',
        expectedRevision: 0,
      },
      { actor: 'owner' },
    );
    enq(project.id, card.id, 'no-revision-check', 'g4', { purpose: 'follow-up' });
    expect(
      getDraft(app, { user: 'owner', projectId: project.id, cardId: card.id, purpose: 'follow-up' })
        ?.body,
    ).toBe('keep');
    claimNextQueuedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id },
      { actor: 'owner' },
    );
    expect(() =>
      reclaimUncertainMessage(
        app,
        { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
        { actor: 'owner' },
      ),
    ).toThrowError(/claimed/i);
    deliverClaimedMessage(
      app,
      { user: 'owner', projectId: project.id, cardId: card.id, messageId: m.id },
      { actor: 'owner' },
    );
    expect(() =>
      withdrawQueuedMessage(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        messageId: m.id,
      }),
    ).toThrowError(/delivered/i);
    expect(() =>
      withdrawQueuedMessage(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        messageId: 99999,
      }),
    ).toThrowError(/not found/i);
  });
  it('exact-draft enqueue clears draft; bad purpose rejected', () => {
    const { project, card } = seed();
    saveDraft(
      app,
      {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
        body: 'exact',
        expectedRevision: 0,
      },
      { actor: 'owner' },
    );
    enq(project.id, card.id, 'exact', 'e1', { purpose: 'follow-up', expectedDraftRevision: 1 });
    expect(
      getDraft(app, {
        user: 'owner',
        projectId: project.id,
        cardId: card.id,
        purpose: 'follow-up',
      }),
    ).toBeNull();
    expect(() => enq(project.id, card.id, 'x', 'e2', { purpose: 'Bad Purpose' })).toThrowError(
      /slug/i,
    );
  });
});
