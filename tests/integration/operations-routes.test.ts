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
import { admitCapacity, setCapacityLimit } from '../../src/server/operations/capacity.js';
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

describe('GET /api/v1/operations/active-runs', () => {
  it('refuses anonymous requests with 401', async () => {
    const server = await build();
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/operations/active-runs' })).statusCode,
    ).toBe(401);
  });
  it('returns the view and rejects malformed projectId', async () => {
    const server = await build();
    const jar = await signIn(server);
    const ok = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/active-runs',
      headers: headers(jar),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ active: [], waiting: [], recovery: [] });
    const filtered = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/active-runs?projectId=0',
      headers: headers(jar),
    });
    expect(filtered.statusCode).toBe(200);
    const bad = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/active-runs?projectId=abc',
      headers: headers(jar),
    });
    expect(bad.statusCode).toBe(400);
  });
  it('capacity endpoint: unlimited default, malformed id rejected', async () => {
    const server = await build();
    const jar = await signIn(server);
    const ok = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/capacity?projectId=1',
      headers: headers(jar),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      effective: { concurrency: null, runtimeMs: null },
      remaining: { concurrency: null, runtimeMs: null },
      pauses: [],
    });
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/operations/capacity?projectId=x',
          headers: headers(jar),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/operations/capacity' })).statusCode,
    ).toBe(401);
  });

  it('capacity endpoint measures an active interval through the production clock', async () => {
    setCapacityLimit(
      app,
      { scopeType: 'project', scopeKey: 'project:1', runtimeMs: 60_000 },
      { now: () => new Date(1_000) },
    );
    admitCapacity(
      app,
      {
        projectKey: 'project:1',
        schedulerId: 's',
        invocationId: 'route-a',
        idempotencyKey: 'k-route-a',
      },
      { now: () => new Date(1_000) },
    );
    const server = await build();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/capacity?projectId=1',
      headers: headers(jar),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().remaining.runtimeMs).toBeGreaterThan(59_000);
    expect(res.json().remaining.runtimeMs).toBeLessThanOrEqual(60_000);
  });
});
