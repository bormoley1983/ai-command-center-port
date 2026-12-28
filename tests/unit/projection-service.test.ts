import { describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { createCard } from '../../src/server/board/cards.js';
import { createRun, savePlanRevision, transitionRun } from '../../src/server/runs/store.js';
import { askRunQuestion } from '../../src/server/runs/planner.js';
import {
  clampLimit,
  getAttention,
  getDesk,
  markViewed,
} from '../../src/server/board/projection.js';

function setup(): { app: AppDatabase; projectId: number } {
  const app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  const p = registerProject(app, { path: process.cwd(), alias: 'A' }, { isReadable: () => true });
  return { app, projectId: p.id };
}
function runTo(
  app: AppDatabase,
  projectId: number,
  title: string,
  target:
    'awaiting_plan_approval' | 'awaiting_answer' | 'awaiting_acceptance' | 'recovery_required',
  area = 'core',
) {
  const card = createCard(app, { projectId, title, area }, { actor: 'o' });
  const run = createRun(app, { cardId: card.id, projectId, goal: 'g' }, { actor: 'o' });
  let r = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: 1, reason: 's' },
    { actor: 'o' },
  );
  const rev = savePlanRevision(
    app,
    {
      runId: run.id,
      plan: {
        goal: 'g',
        steps: [],
        roleAssignments: { coordinator: 'coord', worker: 'worker-1', reviewer: 'rev' },
        readScope: [],
        commands: [],
      },
    },
    { actor: 'o' },
  );
  const step = (
    to: Parameters<typeof transitionRun>[2]['to'],
    extra: Record<string, unknown> = {},
  ): void => {
    r = transitionRun(
      app,
      run.id,
      { to, expectedStateVersion: r.stateVersion, reason: 'x', ...extra },
      { actor: 'o' },
    );
  };
  if (target === 'awaiting_plan_approval') {
    step('awaiting_plan_approval');
  } else if (target === 'awaiting_answer') {
    step('awaiting_plan_approval');
    step('executing');
    r = askRunQuestion(
      app,
      {
        runId: run.id,
        planRevisionId: rev.id,
        question: 'Pick one?',
        expectedStateVersion: r.stateVersion,
      },
      { actor: 'o' },
    ).run;
  } else if (target === 'awaiting_acceptance') {
    step('awaiting_plan_approval');
    step('executing');
    step('reviewing');
    step('awaiting_acceptance');
  } else if (target === 'recovery_required') {
    step('awaiting_plan_approval');
    step('executing');
    step('recovery_required');
  }
  return { card, run: r };
}
describe('projection service', () => {
  it('clamps and validates limits', () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(999)).toBe(100);
    expect(() => clampLimit(0)).toThrow(/positive integer/);
  });
  it('filters desk by area/state/assignee, paginates by token, rebuilds on bad token', () => {
    const { app, projectId } = setup();
    const a = runTo(app, projectId, 'approval', 'awaiting_plan_approval');
    runTo(app, projectId, 'other', 'awaiting_plan_approval', 'docs');
    createCard(app, { projectId, title: 'plain', area: 'core' }, { actor: 'o' });
    const byArea = getDesk(app, { actor: 'o', projectId, area: 'core' });
    expect(byArea.items.map((i) => i.cardId)).toContain(a.card.id);
    expect(byArea.items.every((i) => i.area === 'core')).toBe(true);
    expect(getDesk(app, { actor: 'o', projectId, state: 'waiting' }).items).toHaveLength(2);
    expect(getDesk(app, { actor: 'o', projectId, assignee: 'worker-1' }).items).toHaveLength(2);
    expect(getDesk(app, { actor: 'o', projectId, assignee: 'nobody' }).items).toHaveLength(0);
    expect(getDesk(app, { actor: 'o', projectId, state: 'done' }).items).toHaveLength(0);
    expect(() => getDesk(app, { actor: 'o', projectId, limit: 0 })).toThrow();
    const p1 = getDesk(app, { actor: 'o', projectId, limit: 1 });
    expect(p1.next).not.toBeNull();
    const p2 = getDesk(app, { actor: 'o', projectId, limit: 1, pageToken: p1.next! });
    expect(p2.items[0]!.cardId).not.toBe(p1.items[0]!.cardId);
    const rebuilt = getDesk(app, { actor: 'o', projectId, pageToken: 'garbage' });
    expect(rebuilt.items[0]!.cardId).toBe(p1.items[0]!.cardId);
    expect(() => getDesk(app, { actor: 'o', projectId: 999 })).toThrow();
    app.close();
  });
  it('continuation token restarts on a receipt-only viewedRev change', () => {
    const { app, projectId } = setup();
    const r1 = runTo(app, projectId, 'first', 'awaiting_acceptance');
    runTo(app, projectId, 'second', 'awaiting_plan_approval');
    const p1 = getAttention(app, { actor: 'o', limit: 1 });
    expect(p1.next).not.toBeNull();
    const p2 = getAttention(app, { actor: 'o', limit: 1, pageToken: p1.next! });
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]!.requestId).not.toBe(p1.items[0]!.requestId);
    // Mark the first result viewed: event seq is unchanged, only viewedRev moves.
    markViewed(app, 'o', `run-${r1.run.id}-${r1.run.stateVersion}`);
    const stale = getAttention(app, { actor: 'o', limit: 1, pageToken: p1.next! });
    expect(stale.items[0]!.requestId).toBe(p1.items[0]!.requestId);
    expect(stale.viewedRev).toBe(1);
    app.close();
  });
  it('orders attention by priority then enqueue sequence', () => {
    const { app, projectId } = setup();
    const q = runTo(app, projectId, 'q', 'awaiting_answer');
    runTo(app, projectId, 'rev', 'awaiting_acceptance');
    runTo(app, projectId, 'rec', 'recovery_required');
    runTo(app, projectId, 'appr', 'awaiting_plan_approval');
    const att = getAttention(app, { actor: 'o' });
    expect(att.items.map((i) => i.reason)).toEqual(['recovery', 'approval', 'answer', 'review']);
    expect(att.items.find((i) => i.reason === 'answer')!.requestId).toBe(`question-${q.card.id}`);
    expect(getAttention(app, { actor: 'o', reason: 'answer' }).items).toHaveLength(1);
    expect(getAttention(app, { actor: 'o', text: 'Pick one?' }).items).toHaveLength(1);
    expect(getAttention(app, { actor: 'o', text: 'nope' }).items).toHaveLength(0);
    expect(() => getAttention(app, { actor: 'o', projectId: 42 })).toThrow();
    const p1 = getAttention(app, { actor: 'o', limit: 2 });
    const p2 = getAttention(app, { actor: 'o', limit: 2, pageToken: p1.next! });
    expect(p2.items).toHaveLength(2);
    expect(p1.items.map((i) => i.requestId)).not.toEqual(p2.items.map((i) => i.requestId));
    expect(getAttention(app, { actor: 'o', projectId }).items).toHaveLength(4);
    expect(getAttention(app, { actor: 'o', pageToken: 'bad' }).items).toHaveLength(4);
    app.close();
  });
  it('non-attention runs project with no reason; title search matches', () => {
    const { app, projectId } = setup();
    const card = createCard(app, { projectId, title: 'Uniqueness marker' }, { actor: 'o' });
    const run = createRun(app, { cardId: card.id, projectId, goal: 'g' }, { actor: 'o' });
    let r = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: 1, reason: 's' },
      { actor: 'o' },
    );
    savePlanRevision(
      app,
      {
        runId: run.id,
        plan: {
          goal: 'g',
          steps: [],
          roleAssignments: { coordinator: 'c', worker: 'w', reviewer: 'r' },
          readScope: [],
          commands: [],
        },
      },
      { actor: 'o' },
    );
    r = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: r.stateVersion, reason: 'p' },
      { actor: 'o' },
    );
    transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: r.stateVersion, reason: 'go' },
      { actor: 'o' },
    );
    const desk = getDesk(app, { actor: 'o', projectId });
    expect(desk.items[0]!.reason).toBeNull();
    expect(desk.items[0]!.allowedActions).toEqual(['open']);
    expect(getAttention(app, { actor: 'o' }).items).toHaveLength(0);
    expect(getAttention(app, { actor: 'o', text: 'uniqueness' }).items).toHaveLength(0);
    app.close();
  });
  it('done lane and malformed role assignments degrade to null assignee', () => {
    const { app, projectId } = setup();
    const done = createCard(app, { projectId, title: 'done one' }, { actor: 'o' });
    app.statement("UPDATE cards SET status = 'done' WHERE id = ?").run(done.id);
    const card = createCard(app, { projectId, title: 'bad roles' }, { actor: 'o' });
    const run = createRun(app, { cardId: card.id, projectId, goal: 'g' }, { actor: 'o' });
    app
      .statement(
        "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (?, 1, 1, 'g', '[]', '{bad', '[]', '[]', '2026-01-01T00:00:00Z')",
      )
      .run(run.id);
    const desk = getDesk(app, { actor: 'o', projectId });
    expect(desk.items.find((i) => i.cardId === done.id)!.lane).toBe('done');
    expect(desk.items.find((i) => i.cardId === card.id)!.assignee).toBeNull();
    app.close();
  });
  it('queued cards sort before inbox', () => {
    const { app, projectId } = setup();
    const plain = createCard(app, { projectId, title: 'plain' }, { actor: 'o' });
    const queued = createCard(app, { projectId, title: 'queued' }, { actor: 'o' });
    app.statement('UPDATE cards SET in_queue = 1, queue_order = 1 WHERE id = ?').run(queued.id);
    const desk = getDesk(app, { actor: 'o', projectId });
    expect(desk.items[0]!.cardId).toBe(queued.id);
    expect(desk.items[1]!.cardId).toBe(plain.id);
    app.close();
  });
});

describe('projection branches', () => {
  it('distinct approval identities, stale token restart, markViewed validation, clampLimit', async () => {
    const {
      getAttention: ga,
      clampLimit: cl,
      markViewed,
    } = await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    const a = runTo(app, projectId, 'Plan card', 'awaiting_plan_approval');
    runTo(app, projectId, 'Second card', 'awaiting_plan_approval');
    const res = ga(app, { actor: 'o' });
    expect(res.items[0]?.actionRef).toContain('awaiting_plan_approval');
    expect(res.items[0]?.requestId).toContain('-' + String(a.run.id) + '-');
    const first = ga(app, { actor: 'o', limit: 1 });
    expect(first.next).not.toBeNull();
    // A token for a different actor digest rebuilds from page one (no throw).
    const again = ga(app, { actor: 'someone-else', pageToken: first.next ?? undefined, limit: 1 });
    expect(again.items.length).toBeGreaterThanOrEqual(1);
    expect(() => cl(0)).toThrow();
    expect(() => cl(1.5)).toThrow();
    expect(cl(999)).toBe(100);
    expect(cl(undefined)).toBe(50);
    expect(() => markViewed(app, 'o', '')).toThrow();
    expect(() => markViewed(app, 'o', 'garbage')).toThrow();
    expect(() => markViewed(app, 'o', 'run-999-1')).toThrow();
    expect(() => markViewed(app, 'o', 'run-1-999')).toThrow();
    const { asOfSeq: seq } = await import('../../src/server/board/projection.js');
    expect(seq(app)).toBeGreaterThan(0);
    app.close();
  });
});

describe('enqueue identity by stateVersion', () => {
  it('second command approval enqueues at its own transition, not the first', async () => {
    const { getAttention } = await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    const { card, run } = runTo(app, projectId, 'Cmd card', 'awaiting_plan_approval');
    let version = run.stateVersion;
    const step = (to: string): { stateVersion: number } => {
      const out = transitionRun(
        app,
        run.id,
        { to: to as never, expectedStateVersion: version, reason: 'x' },
        { actor: 'o' },
      );
      version = out.stateVersion;
      return out;
    };
    let r = step('executing');
    r = step('awaiting_command_approval');
    const firstSeq = (
      app
        .statement<{ seq: number }>(
          "SELECT seq FROM events WHERE run_id = ? AND type = 'run.transitioned' AND payload LIKE '%awaiting_command_approval%' ORDER BY seq ASC",
        )
        .all(run.id) as { seq: number }[]
    )[0]!.seq;
    r = step('executing');
    r = step('awaiting_command_approval');
    const items = getAttention(app, { actor: 'o' }).items.filter((i) => i.cardId === card.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.enqueueSeq).toBeGreaterThan(firstSeq);
    expect(items[0]!.requestId).toContain(`-${r.stateVersion}`);
    app.close();
  });
});

describe('awaiting_answer without open question', () => {
  it('emits no answer item', async () => {
    const { getAttention } = await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    const { run } = runTo(app, projectId, 'No question', 'awaiting_plan_approval');
    let r = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion, reason: 'x' },
      { actor: 'o' },
    );
    r = transitionRun(
      app,
      run.id,
      { to: 'awaiting_answer', expectedStateVersion: r.stateVersion, reason: 'x' },
      { actor: 'o' },
    );
    void r;
    expect(getAttention(app, { actor: 'o' }).items).toHaveLength(0);
    app.close();
  });
});

describe('viewedRevision fallback', () => {
  it('treats a corrupt revision value as zero', async () => {
    const { getAttention } = await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    runTo(app, projectId, 'Rev card', 'awaiting_plan_approval');
    app
      .statement(
        "INSERT INTO app_meta (key, value) VALUES ('attention_viewed_rev:bad', 'not-a-number')",
      )
      .run();
    expect(getAttention(app, { actor: 'bad' }).viewedRev).toBe(0);
    app.close();
  });
});

describe('cycle-cap pause surfacing', () => {
  it('flags cycleCap only when the cap marker binds to the current pause version', async () => {
    const { getAttention, getDesk } = await import('../../src/server/board/projection.js');
    const { appendEvent } = await import('../../src/server/board/events.js');
    const { app, projectId } = setup();
    const { card, run } = runTo(app, projectId, 'Cap card', 'awaiting_plan_approval');
    let r = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion, reason: 'x' },
      { actor: 'o' },
    );
    r = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: r.stateVersion,
        reason: 'cap',
        resumeReason: 'review.cycle.cap_reached',
        resumeState: 'awaiting_plan_approval',
      },
      { actor: 'o' },
    );
    expect(
      getAttention(app, { actor: 'o' }).items.find((i) => i.cardId === card.id)?.cycleCap,
    ).toBe(false);
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'o',
      runId: run.id,
      payload: { pausedAtVersion: r.stateVersion },
    });
    expect(
      getAttention(app, { actor: 'o' }).items.find((i) => i.cardId === card.id)?.cycleCap,
    ).toBe(true);
    expect(
      getDesk(app, { actor: 'o', projectId }).items.find((i) => i.cardId === card.id)?.cycleCap,
    ).toBe(true);
    app.close();
  });
});

describe('enqueueForQuestion earliest match', () => {
  it('orders two open questions by their own asked events', async () => {
    const { getAttention } = await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    const { card, run } = runTo(app, projectId, 'Two Qs', 'awaiting_plan_approval');
    let r = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion, reason: 'x' },
      { actor: 'o' },
    );
    const rev = (
      app
        .statement<{ id: number }>(
          'SELECT id FROM plan_revisions WHERE run_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(run.id) as { id: number }
    ).id;
    r = askRunQuestion(
      app,
      {
        runId: run.id,
        planRevisionId: rev,
        question: 'First?',
        expectedStateVersion: r.stateVersion,
      },
      { actor: 'o' },
    ).run;
    r = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: r.stateVersion, reason: 'x' },
      { actor: 'o' },
    );
    r = askRunQuestion(
      app,
      {
        runId: run.id,
        planRevisionId: rev,
        question: 'Second?',
        expectedStateVersion: r.stateVersion,
      },
      { actor: 'o' },
    ).run;
    void r;
    const items = getAttention(app, { actor: 'o' }).items.filter((i) => i.cardId === card.id);
    expect(items).toHaveLength(2);
    expect(items[0]!.summary).toBe('First?');
    expect(items[0]!.enqueueSeq).toBeLessThan(items[1]!.enqueueSeq);
    app.close();
  });
});

describe('desk unread counts per result', () => {
  it('counts two unseen review results on one card as two unread', async () => {
    const { getDesk, getAttention, markViewed } =
      await import('../../src/server/board/projection.js');
    const { app, projectId } = setup();
    const { card } = runTo(app, projectId, 'Two reviews', 'awaiting_acceptance');
    // Second run on the same card, also awaiting acceptance.
    const run2 = createRun(app, { cardId: card.id, projectId, goal: 'g2' }, { actor: 'o' });
    let r2 = transitionRun(
      app,
      run2.id,
      { to: 'planning', expectedStateVersion: 1, reason: 's' },
      { actor: 'o' },
    );
    savePlanRevision(
      app,
      {
        runId: run2.id,
        plan: {
          goal: 'g2',
          steps: [],
          roleAssignments: { coordinator: 'c', worker: 'w', reviewer: 'r' },
          readScope: [],
          commands: [],
        },
      },
      { actor: 'o' },
    );
    for (const to of [
      'awaiting_plan_approval',
      'executing',
      'reviewing',
      'awaiting_acceptance',
    ] as const) {
      r2 = transitionRun(
        app,
        run2.id,
        { to, expectedStateVersion: r2.stateVersion, reason: 'x' },
        { actor: 'o' },
      );
    }
    const desk = getDesk(app, { actor: 'o', projectId });
    const item = desk.items.find((i) => i.cardId === card.id);
    expect(item?.unreadCount).toBe(2);
    expect(desk.counts.unread).toBe(2);
    expect(desk.counts.cards).toBe(1);
    const attn = getAttention(app, { actor: 'o' });
    expect(attn.counts.unread).toBe(2);
    expect(attn.counts.active).toBe(0);
    markViewed(app, 'o', `run-${r2.id}-${r2.stateVersion}`);
    expect(getAttention(app, { actor: 'o' }).counts.unread).toBe(1);
    expect(getDesk(app, { actor: 'o', projectId }).counts.unread).toBe(1);
    app.close();
  });
});

describe('questions independent of run state', () => {
  it('surfaces an open question on an approval run with answer reason and open-only actions', async () => {
    const { getAttention } = await import('../../src/server/board/projection.js');
    const { appendEvent } = await import('../../src/server/board/events.js');
    const { app, projectId } = setup();
    const { card, run } = runTo(app, projectId, 'Q + approval', 'awaiting_plan_approval');
    const rev = (
      app
        .statement<{ id: number }>(
          'SELECT id FROM plan_revisions WHERE run_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(run.id) as { id: number }
    ).id;
    app
      .statement(
        "INSERT INTO run_questions (run_id, plan_revision_id, question, state, asked_at) VALUES (?, ?, 'Side question?', 'open', '2026-01-01T00:00:00Z')",
      )
      .run(run.id, rev);
    const qid = Number(
      (
        app
          .statement<{ id: number }>('SELECT id FROM run_questions WHERE run_id = ?')
          .get(run.id) as { id: number }
      ).id,
    );
    appendEvent(app, {
      type: 'question.asked',
      actor: 'o',
      runId: run.id,
      payload: { questionId: qid, runId: run.id, planRevisionId: rev },
    });
    const items = getAttention(app, { actor: 'o' }).items.filter((i) => i.cardId === card.id);
    const q = items.find((i) => i.actionRef.startsWith('question-'));
    expect(q?.reason).toBe('answer');
    expect(q?.allowedActions).toEqual(['open']);
    expect(items.some((i) => i.reason === 'approval')).toBe(true);
    app.close();
  });
});
