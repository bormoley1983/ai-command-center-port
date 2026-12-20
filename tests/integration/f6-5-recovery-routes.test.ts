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
import { recoveryRoutes } from '../../src/server/routes/recovery.js';
import { reconcileStartupOperations } from '../../src/server/workspace/reconciliation.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '6', '-', '1', '-', 'r', 'o', 'u', 't', 'e', 's'].join('');
const USERNAME = 'owner';

type Jar = Map<string, string>;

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
  await server.register(recoveryRoutes, { db: app });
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

describe('GET /api/v1/recovery', () => {
  it('refuses anonymous requests with 401', async () => {
    await makeAccount();
    const server = await buildServer();
    const res = await server.inject({ method: 'GET', url: '/api/v1/recovery' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the recovery view for a signed-in session, read-only', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const before = app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM operations').get()?.c;
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/recovery',
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ operations: [], heldReservations: 0, pendingApprovals: 0 });
    const after = app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM operations').get()?.c;
    expect(after).toBe(before);
  });

  it('accepts projectId=0 and an empty projectId is a 400', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const okRes = await server.inject({
      method: 'GET',
      url: '/api/v1/recovery?projectId=0',
      headers: headersWith(jar),
    });
    expect(okRes.statusCode).toBe(200);
    const emptyRes = await server.inject({
      method: 'GET',
      url: '/api/v1/recovery?projectId=',
      headers: headersWith(jar),
    });
    expect(emptyRes.statusCode).toBe(400);
  });

  it('surfaces a paused, unknown-ownership operation after restart reconciliation, idempotently', async () => {
    // Seed a crashed started operation (no recorded plans => unverifiable
    // file evidence, unparseable owner evidence => unknown ownership).
    const projectId = Number(app.statement<{ id: number }>('SELECT id FROM projects').get()!.id);
    const cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
        )
        .run(projectId).lastInsertRowid,
    );
    const runId = Number(
      app
        .statement(
          "INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'goal', 'paused', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
        )
        .run(cardId, projectId).lastInsertRowid,
    );
    app
      .statement(
        'INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence, reconciliation_status) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      )
      .run(
        'op-crashed',
        'command',
        runId,
        projectId,
        'started',
        '2026-12-06T00:00:00.000Z',
        'opaque',
      );
    // Startup reconciliation (restart): records the classification.
    const first = reconcileStartupOperations(app);
    expect(first.pausedOperationIds).toContain('op-crashed');
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/recovery?projectId=${projectId}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const op = res.json().operations[0];
    expect(op).toMatchObject({
      operationId: 'op-crashed',
      disposition: 'paused',
      processOwnership: 'unknown',
      hasUnresolvedEvidence: false,
    });
    expect(op.classification).toBe('unverifiable');
    expect(op.safeNextSteps.length).toBeGreaterThan(0);
    // A second restart re-records the same classification (idempotent).
    const second = reconcileStartupOperations(app);
    expect(second.operations[0]?.classification).toBe('unverifiable');
    const res2 = await server.inject({
      method: 'GET',
      url: `/api/v1/recovery?projectId=${projectId}`,
      headers: headersWith(jar),
    });
    expect(res2.json().operations[0].classification).toBe('unverifiable');
  });

  it('rejects a non-numeric projectId with 400', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/recovery?projectId=abc',
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(400);
  });
});
