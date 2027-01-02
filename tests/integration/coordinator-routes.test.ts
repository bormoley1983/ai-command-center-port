import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { operationsRoutes } from '../../src/server/routes/operations.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const PASS = 'operations-test-pass';
let app: AppDatabase;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app
    .statement(
      "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', '/tmp/fixture', 0, '2026-12-06T00:00:00.000Z', 1)",
    )
    .run();
});
afterEach(() => app.close());

type Jar = Map<string, string>;
function merge(jar: Jar, res: { headers: Record<string, unknown> }): void {
  const raw = res.headers['set-cookie'];
  for (const entry of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
    const first = String(entry).split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
}
function headers(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const parts = [...jar.entries()].map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? { cookie: parts.join('; '), ...extra } : extra;
}
async function build(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _request, reply) => {
    const m = mapErrorToEnvelope(error);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(operationsRoutes, { db: app });
  await server.ready();
  return server;
}
async function signIn(server: FastifyInstance): Promise<Jar> {
  await createAccount(app, { username: 'owner', credential: await hashPassword(PASS, FLOOR) });
  const jar: Jar = new Map();
  merge(jar, await server.inject({ method: 'GET', url: '/api/v1/session', headers: headers(jar) }));
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: PASS },
    headers: headers(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  merge(jar, login);
  expect(login.statusCode).toBe(200);
  expect(jar.has(SESSION_COOKIE_NAME)).toBe(true);
  return jar;
}

describe('S14 coordinator mutation routes', () => {
  it('requires CSRF and idempotency-key, then stops with replay on duplicate key', async () => {
    const server = await build();
    const jar = await signIn(server);
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/runs/1/stop',
      headers: headers(jar, { 'idempotency-key': 'k1' }),
      payload: {},
    });
    expect(noCsrf.statusCode).toBe(403);
    const noKey = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/runs/1/stop',
      headers: headers(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
      payload: {},
    });
    expect(noKey.statusCode).toBe(400);
    const ok = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/queue/clear',
      headers: headers(jar, {
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': 'clear-1',
      }),
      payload: {},
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, data: { removedCount: 0 } });
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/queue/clear',
      headers: headers(jar, {
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': 'clear-1',
      }),
      payload: {},
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(ok.json());
    const unauth = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/queue/clear',
      headers: { 'idempotency-key': 'x' },
      payload: {},
    });
    expect(unauth.statusCode).toBe(401);
  });
});

describe('S14 coordinator route guards', () => {
  it('rejects unauthenticated stop, bad queue payload and stale stop', async () => {
    const server = await build();
    expect(
      (await server.inject({ method: 'POST', url: '/api/v1/operations/runs/1/stop', payload: {} }))
        .statusCode,
    ).toBe(401);
    const jar = await signIn(server);
    const auth = {
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      'idempotency-key': 'bad-queue',
    };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/operations/queue/remove',
          headers: headers(jar, auth),
          payload: { ledgerIds: [] },
        })
      ).statusCode,
    ).toBe(400);
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/runs/1/stop',
      headers: headers(jar, { ...auth, 'idempotency-key': 'stale-1' }),
      payload: { expectedReservationId: 999 },
    });
    expect(stale.statusCode).toBe(409);
  });
});

describe('S14 coordinator route actions', () => {
  it('stop, recheck, remove and clear succeed through HTTP', async () => {
    const cardId = app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1, 'default', 'f', '', 'open', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
      )
      .run().lastInsertRowid as number;
    const runId = app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, 1, 'g', 'executing', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
      )
      .run(cardId).lastInsertRowid as number;
    app
      .statement(
        "INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at, owner_pid) VALUES (1, ?, '/tmp/fixture', 'held', '2026-12-29T00:00:00.000Z', NULL)",
      )
      .run(runId);
    app
      .statement(
        "INSERT INTO scheduler_budget_accounts (scope, limit_amount, created_at) VALUES ('acct', 100, '2026-12-29T00:00:00.000Z') ON CONFLICT(scope) DO NOTHING",
      )
      .run();
    const ledgerId = app
      .statement(
        "INSERT INTO scheduler_budget_ledger (account_id, scheduler_id, run_id, kind, amount, state, idempotency_key, created_at, updated_at) VALUES (1, 's', ?, 'waiting', 1, 'waiting', 'route-wait-1', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
      )
      .run(runId).lastInsertRowid as number;
    const server = await build();
    const jar = await signIn(server);
    const call = async (url: string, key: string, payload: Record<string, unknown>) =>
      server.inject({
        method: 'POST',
        url,
        headers: headers(jar, {
          'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
          'idempotency-key': key,
        }),
        payload,
      });
    expect(
      (await call(`/api/v1/operations/runs/${String(runId)}/stop`, 'route-stop', {})).statusCode,
    ).toBe(200);
    const recheck = await call(
      `/api/v1/operations/runs/${String(runId)}/recheck`,
      'route-recheck',
      {},
    );
    expect(recheck.statusCode).toBe(200);
    expect(recheck.json()).toMatchObject({ data: { outcome: 'terminated' } });
    expect(
      (await call('/api/v1/operations/queue/remove', 'route-remove', { ledgerIds: [ledgerId] }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call('/api/v1/operations/queue/remove', 'route-remove-nonumber', { ledgerIds: ['x'] }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await call(`/api/v1/operations/runs/${String(runId)}/recheck`, 'route-recheck-badtypes', {
          expectedReservationId: 'x',
          expectedOwnerPid: 'y',
        })
      ).statusCode,
    ).toBe(200);
    expect((await call('/api/v1/operations/queue/clear', 'route-clear', {})).statusCode).toBe(200);
  });
});

describe('S14 coordinator routes with injected clock', () => {
  it('clear succeeds when operationsRoutes receives a now clock', async () => {
    const server = Fastify({ logger: false });
    await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
    server.setErrorHandler((error, _request, reply) => {
      const m = mapErrorToEnvelope(error);
      return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
    });
    await server.register(authRoutes, {
      db: app,
      rateLimiter: new LoginRateLimiter(),
      cookieSecure: false,
    });
    await server.register(operationsRoutes, {
      db: app,
      now: () => new Date('2026-12-29T10:00:00.000Z'),
    });
    await server.ready();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/queue/clear',
      headers: headers(jar, {
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': 'clock-clear',
      }),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: { removedCount: 0 } });
  });
});

describe('S14 coordinator route branch coverage', () => {
  it('covers numeric expected fields and idempotency intent conflict', async () => {
    const cardId = app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1, 'default', 'f', '', 'open', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
      )
      .run().lastInsertRowid as number;
    const runId = app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, 1, 'g', 'executing', 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')",
      )
      .run(cardId).lastInsertRowid as number;
    const resId = app
      .statement(
        "INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at, owner_pid) VALUES (1, ?, '/tmp/fixture', 'held', '2026-12-29T00:00:00.000Z', 42)",
      )
      .run(runId).lastInsertRowid as number;
    const server = await build();
    const jar = await signIn(server);
    const call = async (url: string, key: string, payload: Record<string, unknown>) =>
      server.inject({
        method: 'POST',
        url,
        headers: headers(jar, {
          'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
          'idempotency-key': key,
        }),
        payload,
      });
    expect(
      (
        await call(`/api/v1/operations/runs/${String(runId)}/stop`, 'both-num', {
          expectedReservationId: resId,
          expectedOwnerPid: 42,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(`/api/v1/operations/runs/${String(runId)}/recheck`, 'both-num', {
          expectedReservationId: resId,
          expectedOwnerPid: 43,
        })
      ).statusCode,
    ).toBe(409);
    const noBody = async (url: string, key: string) =>
      server.inject({
        method: 'POST',
        url,
        headers: headers(jar, {
          'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
          'idempotency-key': key,
        }),
      });
    expect(
      (await noBody(`/api/v1/operations/runs/${String(runId)}/stop`, 'nob-body-stop')).statusCode,
    ).toBe(409);
    expect(
      (await noBody(`/api/v1/operations/runs/${String(runId)}/recheck`, 'nob-body-recheck'))
        .statusCode,
    ).toBe(200);
    expect((await noBody('/api/v1/operations/queue/remove', 'nob-body-remove')).statusCode).toBe(
      400,
    );
  });
});
