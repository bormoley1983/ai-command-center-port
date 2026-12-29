/**
 * F6-1 apply-intent ROUTE guards (plan F6-1 Tests: "Verify auth, CSRF,
 * typed conflicts, event atomicity and restart of intent-only
 * operations").
 *
 * The service-level behaviour (typed conflicts, event atomicity,
 * idempotent replay, restart of intent-only operations) is covered by
 * tests/integration/f6-1-apply-intent.test.ts against `applyIntent`
 * directly. This file covers the HTTP boundary that file cannot reach:
 *
 * - anonymous requests are refused 401 BEFORE any state access;
 * - an admitted session without the CSRF token is refused 403;
 * - a mutation without an Idempotency-Key is refused 400 (the route
 *   REQUIRES the key — a guarded apply must never be replayable by
 *   accident);
 * - a malformed body is refused 400 by the route schema before the
 *   handler runs;
 * - an unknown run is a typed 404 (resource check first, so probing
 *   run ids reveals nothing about proposals or reservations).
 *
 * Harness pattern: tests/integration/run-routes.test.ts (real Fastify +
 * cookie plugin, real migrated in-memory DB, real login/CSRF issuance).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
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
import { runRoutes } from '../../src/server/routes/runs.js';
import { SafeApplyBackend } from '../../src/server/workspace/safe-apply-backend.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { createRun } from '../../src/server/runs/store.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '6', '-', '1', '-', 'r', 'o', 'u', 't', 'e', 's'].join('');
const USERNAME = 'owner';

type Jar = Map<string, string>;

let app: AppDatabase;
let projectId: number;
let cardId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', '/tmp/fixture', 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run().lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
});

async function makeAccount(): Promise<void> {
  const credential = await hashPassword(ACCOUNT_PASS, FLOOR);
  createAccount(app, { username: USERNAME, credential });
}

function mergeCookies(jar: Jar, res: { headers: Record<string, unknown> }): void {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = String(entry).split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function headersWith(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const parts = [...jar.entries()].map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? { cookie: parts.join('; '), ...extra } : extra;
}

async function buildServer(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(runRoutes, { db: app });
  await server.ready();
  return server;
}

async function buildServerWithBackend(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(runRoutes, { db: app, applyBackend: new SafeApplyBackend() });
  await server.ready();
  return server;
}

async function signIn(server: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  const status = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(jar),
  });
  mergeCookies(jar, status);
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: ACCOUNT_PASS },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

/** A valid apply-intent body (proposalDigest + expectedRunVersion). */
function validBody(): { proposalDigest: string; expectedRunVersion: number } {
  return { proposalDigest: 'a'.repeat(64), expectedRunVersion: 1 };
}

describe('POST /api/v1/runs/:id/apply-intent — route guards', () => {
  it('refuses anonymous requests with 401 before any state access', async () => {
    await makeAccount();
    const server = await buildServer();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/apply-intent',
      payload: validBody(),
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('refuses an admitted session without the CSRF token with 403', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/apply-intent',
      payload: validBody(),
      headers: headersWith(jar, { 'idempotency-key': randomUUID() }),
    });
    expect(res.statusCode).toBe(403);
    await server.close();
  });

  it('refuses a mutation without an Idempotency-Key with 400', async () => {
    await makeAccount();
    // The route checks the resource FIRST (unknown run -> 404 before the
    // key check), so the key guard is only observable on an EXISTING run.
    const run = createRun(
      app,
      { cardId, projectId, goal: 'feature' },
      { now: () => new Date('2026-12-07T12:00:00.000Z'), actor: USERNAME },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(run.id)}/apply-intent`,
      payload: validBody(),
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('refuses a malformed body with 400 (schema before handler)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // Missing proposalDigest entirely; also an unknown run id that the
    // handler would 404 — schema validation must win.
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999999/apply-intent',
      payload: { expectedRunVersion: 1 },
      headers: headersWith(jar, {
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': randomUUID(),
      }),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('answers an unknown run with a typed 404 (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999999/apply-intent',
      payload: validBody(),
      headers: headersWith(jar, {
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': randomUUID(),
      }),
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('not found');
    await server.close();
  });
});

describe('P06 application-support gate', () => {
  it('reports production writes unavailable for an authenticated session', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/application-support',
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ available: false, backendId: null });
    await server.close();
  });

  it('returns 404 for an unknown operation journal', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/operations/nope/journal',
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });
});

describe('P06 operation routes with injected backend', () => {
  it('reports availability and refuses unknown operations through the apply route', async () => {
    await makeAccount();
    const server = await buildServerWithBackend();
    const jar = await signIn(server);
    const support = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/application-support',
      headers: headersWith(jar),
    });
    expect(support.json()).toMatchObject({ available: true, backendId: 'safe-apply-backend' });
    const missingCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/nope/apply',
      headers: headersWith(jar),
    });
    expect(missingCsrf.statusCode).toBe(403);
    const unknown = await server.inject({
      method: 'POST',
      url: '/api/v1/operations/nope/apply',
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expect(unknown.statusCode).toBeGreaterThanOrEqual(400);
    await server.close();
  });
});
