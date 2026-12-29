import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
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
import { createCard } from '../../src/server/board/cards.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { authRoutes } from '../../src/server/routes/auth.js';
import { conversationRoutes } from '../../src/server/routes/conversation.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

let app: AppDatabase;
let root: string;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'p08-routes-'));
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});

async function build() {
  await createAccount(app, {
    username: 'owner',
    credential: await hashPassword('horse', {
      n: CALIBRATION_LADDER[0]!,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  });
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((e, _r, reply) => {
    const m = mapErrorToEnvelope(e);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(conversationRoutes, { db: app });
  await server.ready();
  const jar = new Map<string, string>();
  const collect = (res: { headers: Record<string, unknown> }) => {
    const rawCookies = res.headers['set-cookie'];
    const list =
      rawCookies === undefined ? [] : Array.isArray(rawCookies) ? rawCookies : [rawCookies];
    for (const e of list) {
      const [kv] = e.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
  };
  const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
  collect(probe);
  const csrfToken = (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
  const _login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: {
      cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': csrfToken,
    },
  });
  if (_login.statusCode !== 200) {
    throw new Error(`sign-in failed ${_login.statusCode}: ${_login.body}`);
  }
  collect(_login);
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return { server, cookieHeader, csrf: () => jar.get(CSRF_COOKIE_NAME) ?? '' };
}
function seed() {
  const project = registerProject(app, { path: root, alias: 'p08' }, { actor: 'owner' });
  const card = createCard(app, { projectId: project.id, title: 'Task' }, { actor: 'owner' });
  return { project, card };
}
describe('conversation routes', () => {
  it('requires session, records history once, and persists drafts across reads', async () => {
    const { project, card } = seed();
    const { server, cookieHeader, csrf } = await build();
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/history?projectId=${project.id}`,
        })
      ).statusCode,
    ).toBe(401);
    const post = () =>
      server.inject({
        method: 'POST',
        url: `/api/v1/cards/${card.id}/history`,
        payload: { projectId: project.id, kind: 'user', body: 'first' },
        headers: { cookie: cookieHeader(), 'x-csrf-token': csrf(), 'idempotency-key': 'intent-1' },
      });
    expect((await post()).statusCode).toBe(201);
    expect((await post()).statusCode).toBe(200);
    const history = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/history?projectId=${project.id}`,
      headers: { cookie: cookieHeader() },
    });
    expect((history.json() as { entries: unknown[] }).entries).toHaveLength(1);
    const put = await server.inject({
      method: 'PUT',
      url: `/api/v1/cards/${card.id}/drafts/follow-up`,
      payload: { projectId: project.id, body: 'my draft', expectedRevision: 0 },
      headers: { cookie: cookieHeader(), 'x-csrf-token': csrf() },
    });
    expect(put.statusCode).toBe(200);
    const got = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/drafts/follow-up?projectId=${project.id}`,
      headers: { cookie: cookieHeader() },
    });
    expect((got.json() as { draft: { body: string } }).draft.body).toBe('my draft');
    const stale = await server.inject({
      method: 'PUT',
      url: `/api/v1/cards/${card.id}/drafts/follow-up`,
      payload: { projectId: project.id, body: 'stale', expectedRevision: 0 },
      headers: { cookie: cookieHeader(), 'x-csrf-token': csrf() },
    });
    expect(stale.statusCode).toBe(409);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/cards/nope/history?projectId=1',
          headers: { cookie: cookieHeader() },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/drafts/follow-up`,
          headers: { cookie: cookieHeader() },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: `/api/v1/cards/${card.id}/drafts/follow-up`,
          headers: { cookie: cookieHeader(), 'x-csrf-token': csrf() },
        })
      ).statusCode,
    ).toBe(400);
    const badLimit = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/history?projectId=${project.id}&limit=abc`,
      headers: { cookie: cookieHeader() },
    });
    expect(badLimit.statusCode).toBe(400);
    const noProject = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/history`,
      headers: { cookie: cookieHeader() },
    });
    expect(noProject.statusCode).toBe(400);
    const noKey = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${card.id}/history`,
      payload: { projectId: project.id, kind: 'user', body: 'x' },
      headers: { cookie: cookieHeader(), 'x-csrf-token': csrf() },
    });
    expect(noKey.statusCode).toBe(400);
    const noCsrf = await server.inject({
      method: 'PUT',
      url: `/api/v1/cards/${card.id}/drafts/follow-up`,
      payload: { projectId: project.id, body: 'x', expectedRevision: 1 },
      headers: { cookie: cookieHeader() },
    });
    expect(noCsrf.statusCode).toBe(403);
    const otherProject = registerProject(
      app,
      { path: mkdtempSync(join(tmpdir(), 'p08-other-')), alias: 'other' },
      { actor: 'owner' },
    );
    const mismatch = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/history?projectId=${otherProject.id}`,
      headers: { cookie: cookieHeader() },
    });
    expect(mismatch.statusCode).toBe(404);
    const discarded = await server.inject({
      method: 'DELETE',
      url: `/api/v1/cards/${card.id}/drafts/follow-up?projectId=${project.id}`,
      headers: { cookie: cookieHeader(), 'x-csrf-token': csrf() },
    });
    expect((discarded.json() as { discarded: boolean }).discarded).toBe(true);
    await server.close();
  });
});
describe('queued message routes', () => {
  it('queues, lists, withdraws, claims, delivers and reconciles via HTTP', async () => {
    const { project, card } = seed();
    const { server, cookieHeader, csrf } = await build();
    const h = () => ({ cookie: cookieHeader(), 'x-csrf-token': csrf() });
    const post = (url: string, payload?: object, key?: string) =>
      server.inject({
        method: 'POST',
        url,
        payload,
        headers: { ...h(), ...(key ? { 'idempotency-key': key } : {}) },
      });
    expect(
      (await post(`/api/v1/cards/${card.id}/messages`, { projectId: project.id, body: 'one' }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/messages`,
          headers: { cookie: cookieHeader() },
        })
      ).statusCode,
    ).toBe(400);
    expect((await post(`/api/v1/cards/${card.id}/messages/claim-next`)).statusCode).toBe(400);
    expect((await post(`/api/v1/cards/${card.id}/messages/1/withdraw`)).statusCode).toBe(400);
    const first = await post(
      `/api/v1/cards/${card.id}/messages`,
      { projectId: project.id, body: 'one' },
      'rk1',
    );
    expect(first.statusCode).toBe(201);
    const mid = (first.json() as { message: { id: number } }).message.id;
    expect(
      (
        await post(
          `/api/v1/cards/${card.id}/messages`,
          { projectId: project.id, body: 'changed' },
          'rk1',
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages`, { projectId: 999999, body: 'leak' }, 'rk2'))
        .statusCode,
    ).toBe(404);
    const list = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/messages?projectId=${project.id}`,
      headers: { cookie: cookieHeader() },
    });
    expect((list.json() as { messages: unknown[] }).messages).toHaveLength(1);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/messages?projectId=999999`,
          headers: { cookie: cookieHeader() },
        })
      ).statusCode,
    ).toBe(404);
    const claim = await post(
      `/api/v1/cards/${card.id}/messages/claim-next?projectId=${project.id}`,
    );
    expect((claim.json() as { message: { id: number } }).message.id).toBe(mid);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${mid}/withdraw?projectId=${project.id}`))
        .statusCode,
    ).toBe(409);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${mid}/uncertain?projectId=${project.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${mid}/reclaim?projectId=${project.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${mid}/deliver?projectId=${project.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${mid}/deliver?projectId=${project.id}`))
        .statusCode,
    ).toBe(200);
    const withDraft = await post(
      `/api/v1/cards/${card.id}/messages`,
      { projectId: project.id, body: 'with purpose', purpose: 'follow-up' },
      'rk4',
    );
    expect(withDraft.statusCode).toBe(201);
    const wd = (withDraft.json() as { message: { id: number } }).message.id;
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${wd}/withdraw?projectId=${project.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(`/api/v1/cards/${card.id}/messages/${wd}/withdraw?projectId=${project.id}`))
        .statusCode,
    ).toBe(409);
    const emptyClaim = await post(
      `/api/v1/cards/${card.id}/messages/claim-next?projectId=${project.id}`,
    );
    expect((emptyClaim.json() as { message: unknown }).message).toBeNull();
    const history = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/history?projectId=${project.id}`,
      headers: { cookie: cookieHeader() },
    });
    expect(
      (history.json() as { entries: Array<{ body: string }> }).entries.map((e) => e.body),
    ).toEqual(['one']);
  });
});
