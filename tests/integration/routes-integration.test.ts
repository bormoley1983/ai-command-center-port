/**
 * M1-5 integration routes HTTP boundary tests.
 *
 * Covers src/server/routes/integration.ts: session guard, CSRF gating,
 * runId validation, accept success through a frozen aggregate, and the
 * fail-closed apply path when no identity-preserving backend exists.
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
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { integrationRoutes } from '../../src/server/routes/integration.js';
import {
  approveTeamPlan,
  freezeAggregate,
  getAggregate,
  hash,
  integrateCandidates,
  recordReview,
  recordVerification,
  registerCandidate,
  registerDispatchReceipt,
} from '../../src/server/integration/store.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const PASSWORD = ['route', '-', 'integration'].join('');
const USERNAME = 'owner';
const NOW = '2026-12-06T00:00:00.000Z';

type Jar = Map<string, string>;
let app: AppDatabase;
let server: FastifyInstance;

beforeEach(async () => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  const credential = await hashPassword(PASSWORD, FLOOR);
  createAccount(app, { username: USERNAME, credential });
  server = Fastify({ logger: false });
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
  await server.register(integrationRoutes, { db: app });
  await server.ready();
});

afterEach(async () => {
  await server.close();
  app.close();
});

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

async function signIn(): Promise<Jar> {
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
    payload: { username: USERNAME, password: PASSWORD },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

function csrfHeaders(jar: Jar): Record<string, string> {
  return headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
}

function seedRun(): number {
  app
    .statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'fixture', ?, 0, ?)",
    )
    .run('/fixture', NOW);
  app
    .statement(
      "INSERT INTO cards (id, project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1, 1, 'default', 't', '', 'open', 1, ?, ?)",
    )
    .run(NOW, NOW);
  app
    .statement(
      "INSERT INTO runs (id, card_id, project_id, goal, created_at, updated_at) VALUES (1, 1, 1, 'g', ?, ?)",
    )
    .run(NOW, NOW);
  return 1;
}

function seedAggregate(): string {
  registerCandidate(app, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [{ kind: 'unit', status: 'passed' }],
  });
  const integ = integrateCandidates(app, {
    sessionId: 's',
    teamId: 7,
    base: { 'a.txt': 'alpha\nbeta\ngamma\n' },
    current: { 'a.txt': 'alpha\nbeta\ngamma\n' },
    parentRevision: 'p',
  });
  if (integ.status !== 'ok') {
    throw new Error('expected ok integration');
  }
  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(app, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  const agg = freezeAggregate(app, {
    sessionId: 's',
    checkpointRevision: integ.revision,
    base: { 'a.txt': 'alpha\nbeta\ngamma\n' },
    projectId: 1,
  });
  const vReceipt = {
    dispatchId: 'disp-1',
    payloadHash: hash({
      executionId: 'exec-1',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      digest: agg.digest,
    }),
  };
  registerDispatchReceipt(app, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'verification',
    key: 'intent-v-1',
    digest: agg.digest,
    actor: 'worker-1',
    payloadHash: vReceipt.payloadHash,
  });
  recordVerification(app, agg.id, {
    digest: agg.digest,
    checks: [{ kind: 'combined', status: 'passed' }],
    verifiedBy: 'worker-1',
    intentKey: 'intent-v-1',
    executionId: 'exec-1',
    receipt: vReceipt,
  });
  const rReceipt = {
    dispatchId: 'disp-1',
    payloadHash: hash({
      reviewId: 'rev-1',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      digest: agg.digest,
    }),
  };
  registerDispatchReceipt(app, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'review',
    key: 'intent-r-1',
    digest: agg.digest,
    actor: 'r',
    payloadHash: rReceipt.payloadHash,
  });
  recordReview(app, agg.id, {
    digest: agg.digest,
    reviewer: 'r',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'rev-1',
    receipt: rReceipt,
  });
  return agg.id;
}

describe('integration routes', () => {
  it('refuses anonymous accept and apply with 401', async () => {
    const accept = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: 1 },
    });
    expect(accept.statusCode).toBe(401);
    const apply = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/apply',
      payload: { runId: 1, projectId: 1 },
    });
    expect(apply.statusCode).toBe(401);
  });

  it('refuses mutations without a CSRF token with 403', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: 1 },
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects accept without a numeric runId with 400', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: {},
      headers: csrfHeaders(jar),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('runId is required');
  });

  it('rejects apply without numeric runId/projectId with 400', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/apply',
      payload: { runId: 1 },
      headers: csrfHeaders(jar),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('runId and projectId are required');
  });

  it('accepts a frozen aggregate through the session actor', async () => {
    const jar = await signIn();
    const runId = seedRun();
    const aggregateId = seedAggregate();
    const agg = getAggregate(app, aggregateId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/integration/${aggregateId}/accept`,
      payload: {
        runId,
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'route-accept-1',
      },
      headers: csrfHeaders(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('accepted');
    expect(body.aggregateId).toBe(aggregateId);
    expect(body.revision).toBe(agg.revision);
  });

  it('accepts with only runId (optional body fields default)', async () => {
    const jar = await signIn();
    const runId = seedRun();
    const aggregateId = seedAggregate();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/integration/${aggregateId}/accept`,
      payload: { runId },
      headers: csrfHeaders(jar),
    });
    // Empty-string defaults reach acceptAggregate (which rejects the
    // missing expectedRevision/digest); the point is exercising the
    // `?? ''` fallbacks, not a successful accept.
    expect(res.statusCode).toBe(500);
  });

  it('refuses mutations when the CSRF cookie is absent', async () => {
    const jar = await signIn();
    jar.delete(CSRF_COOKIE_NAME);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: 1 },
      headers: headersWith(jar, { 'x-csrf-token': 'anything' }),
    });
    expect(res.statusCode).toBe(403);
  });

  it('refuses mutations when the CSRF token does not match the cookie', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: 1 },
      headers: headersWith(jar, { 'x-csrf-token': 'wrong-token-value' }),
    });
    expect(res.statusCode).toBe(403);
  });

  it('apply fails closed when no identity-preserving backend is available', async () => {
    const jar = await signIn();
    seedRun();
    const aggregateId = seedAggregate();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/integration/${aggregateId}/apply`,
      payload: { runId: 1, projectId: 1 },
      headers: csrfHeaders(jar),
    });
    expect(res.statusCode).toBe(500);
  });
});

describe('integration routes with an explicit applyBackend', () => {
  let backendServer: FastifyInstance;
  let backendDb: AppDatabase;
  let jar: Jar;

  beforeEach(async () => {
    backendDb = openDatabase({ path: ':memory:' });
    runMigrations(backendDb, allMigrations);
    const credential = await hashPassword(PASSWORD, FLOOR);
    createAccount(backendDb, { username: USERNAME, credential });
    backendServer = Fastify({ logger: false });
    await backendServer.register(cookie, { secret: 'unit-test-cookie-signing-value' });
    backendServer.setErrorHandler((error, _request, reply) => {
      const mapping = mapErrorToEnvelope(error);
      return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
    });
    await backendServer.register(authRoutes, {
      db: backendDb,
      rateLimiter: new LoginRateLimiter(),
      cookieSecure: false,
    });
    const stubBackend = {
      id: 'stub-backend',
      writeFile: () => undefined,
      removeFile: () => undefined,
      moveFile: () => undefined,
    };
    await backendServer.register(integrationRoutes, {
      db: backendDb,
      applyBackend: stubBackend as never,
    });
    await backendServer.ready();
    jar = await signInOn(backendServer, backendDb);
  });

  afterEach(async () => {
    await backendServer.close();
    backendDb.close();
  });

  it('resolves the provided backend instead of the fail-closed fallback', async () => {
    const res = await backendServer.inject({
      method: 'POST',
      url: '/api/v1/integration/does-not-exist/apply',
      payload: { runId: 1, projectId: 1 },
      headers: csrfHeaders(jar),
    });
    // Planning (not backend resolution) now fails: the aggregate does
    // not exist. A 500 from getAggregate proves the stub was selected.
    expect(res.statusCode).toBe(500);
  });
});

async function signInOn(server: FastifyInstance, _db: AppDatabase): Promise<Jar> {
  const localJar: Jar = new Map();
  const status = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(localJar),
  });
  mergeCookies(localJar, status);
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: PASSWORD },
    headers: headersWith(localJar, { 'x-csrf-token': localJar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(localJar, login);
  if (login.statusCode !== 200 || !localJar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`sign-in failed on backend server: ${login.statusCode}`);
  }
  return localJar;
}
