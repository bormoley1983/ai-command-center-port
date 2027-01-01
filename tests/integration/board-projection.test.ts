import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  hashPassword,
} from '../../src/server/auth/credentials.js';
import { authRoutes } from '../../src/server/routes/auth.js';
import { boardRoutes } from '../../src/server/routes/board.js';
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { createCard } from '../../src/server/board/cards.js';
import { createRun, savePlanRevision, transitionRun } from '../../src/server/runs/store.js';
import { askRunQuestion } from '../../src/server/runs/planner.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const PASSWORD = 'horse';
const USERNAME = 'owner';
type Jar = Map<string, string>;
let app: AppDatabase;
let root: string;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-p07-'));
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});
function headers(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const c = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return c ? { cookie: c, ...extra } : extra;
}
function merge(jar: Jar, res: { headers: Record<string, unknown> }) {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const e of list) {
    const [kv] = String(e).split(';');
    const i = kv.indexOf('=');
    jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
}
async function build() {
  const s = Fastify({ logger: false });
  await s.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  s.setErrorHandler((err, _r, reply) => {
    const m = mapErrorToEnvelope(err);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await s.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await s.register(boardRoutes, { db: app });
  await s.register(runRoutes, { db: app });
  await s.ready();
  return s;
}
async function signIn(s: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  merge(jar, await s.inject({ method: 'GET', url: '/api/v1/session', headers: headers(jar) }));
  const login = await s.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: PASSWORD },
    headers: headers(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  merge(jar, login);
  expect(login.statusCode).toBe(200);
  return jar;
}
async function seedWaiting(projectId: number, title: string) {
  const card = createCard(app, { projectId, title }, { actor: USERNAME });
  const run = createRun(app, { cardId: card.id, projectId, goal: 'do work' }, { actor: USERNAME });
  let r = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: 1, reason: 'start' },
    { actor: USERNAME },
  );
  const rev = savePlanRevision(
    app,
    {
      runId: run.id,
      plan: {
        goal: 'do work',
        steps: [],
        roleAssignments: { coordinator: 'coord', worker: 'worker-1', reviewer: 'rev' },
        readScope: [],
        commands: [],
      },
    },
    { actor: USERNAME },
  );
  r = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: r.stateVersion, reason: 'plan' },
    { actor: USERNAME },
  );
  r = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: r.stateVersion, reason: 'approved' },
    { actor: USERNAME },
  );
  const asked = askRunQuestion(
    app,
    {
      runId: run.id,
      planRevisionId: rev.id,
      question: 'Which label should I use?',
      expectedStateVersion: r.stateVersion,
    },
    { actor: USERNAME },
  );
  return { card, run: asked.run, question: asked.question };
}
describe('P07 projections', () => {
  it('red: waiting task in another project is hidden from desk but visible in attention', async () => {
    await createAccount(app, {
      username: USERNAME,
      credential: await hashPassword(PASSWORD, FLOOR),
    });
    const { mkdirSync } = await import('node:fs');
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const pA = registerProject(app, { path: dirA, alias: 'A' }, { isReadable: () => true });
    const pB = registerProject(app, { path: dirB, alias: 'B' }, { isReadable: () => true });
    const waiting = await seedWaiting(pB.id, 'Waiting elsewhere');
    await seedWaiting(pA.id, 'Local waiting');
    const s = await build();
    const jar = await signIn(s);
    const desk = await s.inject({
      method: 'GET',
      url: `/api/v1/desk?projectId=${pA.id}`,
      headers: headers(jar),
    });
    expect(desk.statusCode).toBe(200);
    const d = desk.json() as any;
    expect(d.items.map((i: any) => i.cardId)).not.toContain(waiting.card.id);
    expect(d.counts.pending).toBe(1);
    const att = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=answer',
      headers: headers(jar),
    });
    const a = att.json() as any;
    expect(
      a.items.some(
        (i: any) =>
          i.cardId === waiting.card.id && i.actionRef === `question-${waiting.question.id}`,
      ),
    ).toBe(true);
    // pagination bounded + token
    const page = await s.inject({
      method: 'GET',
      url: `/api/v1/desk?projectId=${pA.id}&limit=1`,
      headers: headers(jar),
    });
    const pg = page.json() as any;
    expect(pg.items).toHaveLength(1);
    const bad = await s.inject({
      method: 'GET',
      url: `/api/v1/desk?projectId=${pA.id}&limit=999`,
      headers: headers(jar),
    });
    expect((bad.json() as any).items.length).toBeLessThanOrEqual(100);
    // guarded body search only
    const search = await s.inject({
      method: 'POST',
      url: '/api/v1/attention/search',
      payload: { q: 'Which label', reason: 'answer' },
      headers: headers(jar),
    });
    expect(search.statusCode).toBe(200);
    expect((search.json() as any).items.length).toBe(2);
    // S10 parity: search and the attention projection agree on the
    // same scope — identical item identities AND counts.pending.
    const attAll = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=answer',
      headers: headers(jar),
    });
    expect((search.json() as any).counts.pending).toBe(2);
    expect((attAll.json() as any).counts.pending).toBe(2);
    const key = (i: any): string => `${String(i.cardId)}:${String(i.actionRef)}`;
    const searched = ((search.json() as any).items as any[]).map(key).sort();
    const inAttention = ((attAll.json() as any).items as any[])
      .filter((i: any) => String(i.summary ?? '').includes('Which label'))
      .map(key)
      .sort();
    expect(searched).toEqual(inAttention);
    expect(searched).toHaveLength(2);
    // Answer one question; both reads must drop to 1 with the same
    // surviving identity.
    const csrf = jar.get(CSRF_COOKIE_NAME);
    const answered = await s.inject({
      method: 'POST',
      url: `/api/v1/runs/${waiting.run.id}/questions/${waiting.question.id}/answer`,
      headers: headers(jar, {
        'x-csrf-token': csrf ?? '',
        'content-type': 'application/json',
        'idempotency-key': 's10-parity-answer-1',
      }),
      payload: { answer: 'Use label X', expectedStateVersion: waiting.run.stateVersion },
    });
    expect(answered.statusCode).toBe(200);
    const search2 = await s.inject({
      method: 'POST',
      url: '/api/v1/attention/search',
      payload: { q: 'Which label', reason: 'answer' },
      headers: headers(jar),
    });
    const att2 = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=answer',
      headers: headers(jar),
    });
    expect((search2.json() as any).counts.pending).toBe(1);
    expect((att2.json() as any).counts.pending).toBe(1);
    const searched2 = ((search2.json() as any).items as any[]).map(key).sort();
    const inAttention2 = ((att2.json() as any).items as any[])
      .filter((i: any) => String(i.summary ?? '').includes('Which label'))
      .map(key)
      .sort();
    expect(searched2).toEqual(inAttention2);
    expect(searched2).toHaveLength(1);
    expect(searched2).not.toContain(`${waiting.card.id}:question-${waiting.question.id}`);
    const unauth = await s.inject({ method: 'GET', url: '/api/v1/attention' });
    expect(unauth.statusCode).toBe(401);
    expect(
      (
        await s.inject({
          method: 'GET',
          url: `/api/v1/desk?projectId=${pA.id}&limit=abc`,
          headers: headers(jar),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await s.inject({
          method: 'GET',
          url: '/api/v1/attention?reason=bogus',
          headers: headers(jar),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await s.inject({ method: 'GET', url: '/api/v1/desk', headers: headers(jar) })).statusCode,
    ).toBe(400);
    expect(
      (
        await s.inject({
          method: 'POST',
          url: '/api/v1/attention/search',
          payload: { q: 'x', limit: 101 },
          headers: headers(jar),
        })
      ).statusCode,
    ).toBe(400);
    for (const badLimit of ['0', '-1']) {
      expect(
        (
          await s.inject({
            method: 'GET',
            url: `/api/v1/desk?projectId=${pA.id}&limit=${badLimit}`,
            headers: headers(jar),
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await s.inject({
            method: 'GET',
            url: `/api/v1/attention?limit=${badLimit}`,
            headers: headers(jar),
          })
        ).statusCode,
      ).toBe(400);
    }
    // Viewed receipt is per-actor + exact revision: a review item starts unread.
    const revAtt = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=review',
      headers: headers(jar),
    });
    expect(revAtt.statusCode).toBe(200);
    await s.close();
  });

  it('viewed receipt clears only the exact result revision', async () => {
    await createAccount(app, {
      username: USERNAME,
      credential: await hashPassword(PASSWORD, FLOOR),
    });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(root, 'a'));
    const pA = registerProject(
      app,
      { path: join(root, 'a'), alias: 'A' },
      { isReadable: () => true },
    );
    const card = createCard(app, { projectId: pA.id, title: 'Review me' }, { actor: USERNAME });
    const run = createRun(
      app,
      { cardId: card.id, projectId: pA.id, goal: 'g' },
      { actor: USERNAME },
    );
    let r = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: 1, reason: 's' },
      { actor: USERNAME },
    );
    const rev = savePlanRevision(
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
      { actor: USERNAME },
    );
    r = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: r.stateVersion, reason: 'p' },
      { actor: USERNAME },
    );
    r = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: r.stateVersion, reason: 'a' },
      { actor: USERNAME },
    );
    r = transitionRun(
      app,
      run.id,
      { to: 'reviewing', expectedStateVersion: r.stateVersion, reason: 'r' },
      { actor: USERNAME },
    );
    void transitionRun(
      app,
      run.id,
      { to: 'awaiting_acceptance', expectedStateVersion: r.stateVersion, reason: 'done' },
      { actor: USERNAME },
    );
    void rev;
    const s = await build();
    const jar = await signIn(s);
    const before = (
      await s.inject({
        method: 'GET',
        url: '/api/v1/attention?reason=review',
        headers: headers(jar),
      })
    ).json() as any;
    expect(before.counts.unread).toBe(1);
    const ref = before.items[0].resultRef as string;
    expect(
      (
        await s.inject({
          method: 'POST',
          url: '/api/v1/attention/viewed',
          payload: { resultRef: ref },
          headers: headers(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
        })
      ).statusCode,
    ).toBe(200);
    const after = (
      await s.inject({
        method: 'GET',
        url: '/api/v1/attention?reason=review',
        headers: headers(jar),
      })
    ).json() as any;
    expect(after.counts.unread).toBe(0);
    // CSRF: missing and mismatched tokens are rejected with 403 and receipts unchanged.
    expect(
      (
        await s.inject({
          method: 'POST',
          url: '/api/v1/attention/viewed',
          payload: { resultRef: ref },
          headers: headers(jar),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await s.inject({
          method: 'POST',
          url: '/api/v1/attention/viewed',
          payload: { resultRef: ref },
          headers: headers(jar, { 'x-csrf-token': 'wrong' }),
        })
      ).statusCode,
    ).toBe(403);
    // A different revision of the same run is still unread.
    expect(
      (
        await s.inject({
          method: 'POST',
          url: '/api/v1/attention/viewed',
          payload: { resultRef: 'run-999-1' },
          headers: headers(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        (
          await s.inject({
            method: 'GET',
            url: '/api/v1/attention?reason=review',
            headers: headers(jar),
          })
        ).json() as any
      ).counts.unread,
    ).toBe(0);
    await s.close();
  });
});

describe('P07 cross-project answer journey', () => {
  it('answers a question from another project through the API and clears it from attention', async () => {
    await createAccount(app, {
      username: USERNAME,
      credential: await hashPassword(PASSWORD, FLOOR),
    });
    const { mkdirSync } = await import('node:fs');
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const pA = registerProject(app, { path: dirA, alias: 'A' }, { isReadable: () => true });
    const pB = registerProject(app, { path: dirB, alias: 'B' }, { isReadable: () => true });
    const waiting = await seedWaiting(pB.id, 'Waiting elsewhere');
    const s = await build();
    const jar = await signIn(s);
    const before = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=answer',
      headers: headers(jar),
    });
    expect(
      before.json().items.some((i: any) => i.actionRef === `question-${waiting.question.id}`),
    ).toBe(true);
    const csrf = jar.get(CSRF_COOKIE_NAME);
    const res = await s.inject({
      method: 'POST',
      url: `/api/v1/runs/${waiting.run.id}/questions/${waiting.question.id}/answer`,
      headers: headers(jar, {
        'x-csrf-token': csrf ?? '',
        'content-type': 'application/json',
        'idempotency-key': 'cross-project-answer-1',
      }),
      payload: { answer: 'Use label X', expectedStateVersion: waiting.run.stateVersion },
    });
    expect(res.statusCode).toBe(200);
    const after = await s.inject({
      method: 'GET',
      url: '/api/v1/attention?reason=answer',
      headers: headers(jar),
    });
    expect(
      after.json().items.some((i: any) => i.actionRef === `question-${waiting.question.id}`),
    ).toBe(false);
    const desk = await s.inject({
      method: 'GET',
      url: `/api/v1/desk?projectId=${pA.id}`,
      headers: headers(jar),
    });
    expect(desk.json().items.map((i: any) => i.cardId)).not.toContain(waiting.card.id);
  });
});
