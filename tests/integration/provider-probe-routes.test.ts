/**
 * F3.2 provider probe route integration tests.
 *
 * The probe route runs the REAL probe against the deterministic fake
 * over real loopback HTTP (no stubs): session guard, CSRF gate, the
 * not-configured precondition, the happy-path report, the wrong-key
 * scenario (reported, never thrown) and credential isolation through
 * the route.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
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
import { providerRoutes } from '../../src/server/routes/provider.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import type { ProbeReport } from '../../src/server/provider/probe.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '3', '-', 'p', 'r', 'o', 'b', 'e', '-', 'p', 'a', 's', 's'].join('');
const USERNAME = 'owner';

type Jar = Map<string, string>;

interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;
let sandboxRoot: string;
const liveFakes: LitellmFake[] = [];

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-provider-probe-'));
});

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
  delete process.env[LITELLM_KEY_ENV_NAME];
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
  await server.register(providerRoutes, { db: app });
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

async function saveSettings(server: FastifyInstance, jar: Jar, endpoint: string): Promise<void> {
  const res = await server.inject({
    method: 'PUT',
    url: '/api/v1/provider/settings',
    payload: {
      endpoint,
      defaultModel: 'fake-local',
      models: [
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
      ],
      roleOverrides: { reviewer: 'cloud-fallback' },
      reviewerAlternatives: ['fake-local'],
      expectedRevision: 0,
    },
    headers: headersWith(jar, {
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      'idempotency-key': randomUUID(),
    }),
  });
  if (res.statusCode !== 200) {
    throw new Error(`test settings save failed: ${res.statusCode} ${res.body}`);
  }
}

function probeHeaders(jar: Jar, withCsrf = true): Record<string, string> {
  const headers = headersWith(jar);
  if (withCsrf) {
    headers['x-csrf-token'] = jar.get(CSRF_COOKIE_NAME) ?? '';
  }
  return headers;
}

describe('POST /api/v1/provider/probe', () => {
  it('is session-guarded and CSRF-gated', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({ method: 'POST', url: '/api/v1/provider/probe' });
    expect(anonymous.statusCode).toBe(401);

    const jar = await signIn(server);
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/provider/probe',
      headers: headersWith(jar),
    });
    expect(noCsrf.statusCode).toBe(403);
    await server.close();
  });

  it('answers a typed 409 when no settings are configured', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/provider/probe',
      headers: probeHeaders(jar),
    });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe('conflict');
    expect(String(body.message)).toContain('not configured');
    await server.close();
  });

  it('reports the happy path against the deterministic fake', async () => {
    await makeAccount();
    // The fake serves BOTH configured aliases (the reviewer override
    // resolves to cloud-fallback).
    const endpoint = await startLitellmFake({ models: ['fake-local', 'cloud-fallback'] });
    liveFakes.push(endpoint);
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);

    const res = (await server.inject({
      method: 'POST',
      url: '/api/v1/provider/probe',
      headers: probeHeaders(jar),
    })) as unknown as InjectResult;
    expect(res.statusCode).toBe(200);
    const report = res.json() as unknown as ProbeReport;
    // The stored endpoint is the URL-normalized form (trailing slash).
    expect(report.endpoint).toBe(`${endpoint.url}/`);
    expect(report.checks).toHaveLength(5);
    for (const check of report.checks) {
      expect(check.status, check.id).toBe('supported');
    }
    expect(report.allRolesPermitted).toBe(true);
    // The reviewer resolves to the cloud override: permitted for normal
    // tasks, but NOT local-only eligible — the denial stays actionable.
    const reviewer = report.roles.find((gate) => gate.role === 'reviewer');
    expect(reviewer?.alias).toBe('cloud-fallback');
    expect(reviewer?.classification).toBe('cloud');
    expect(reviewer?.localOnlyAllowed).toBe(false);
    expect(reviewer?.permitted).toBe(true);
    // The probe actually reached the fake.
    expect(endpoint.requests().length).toBeGreaterThanOrEqual(3);
    await server.close();
  });

  it('reports the wrong-key scenario without throwing and without leaking the credential', async () => {
    await makeAccount();
    const expected = ['r', 'o', 'u', 't', 'e', '-', 'k', 'e', 'y'].join('');
    const wrong = ['w', 'r', 'o', 'n', 'g', '-', 'k', 'e', 'y'].join('');
    const endpoint = await startLitellmFake({
      requireApiKey: expected,
      models: ['fake-local', 'cloud-fallback'],
    });
    liveFakes.push(endpoint);
    process.env[LITELLM_KEY_ENV_NAME] = wrong;

    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);

    const res = (await server.inject({
      method: 'POST',
      url: '/api/v1/provider/probe',
      headers: probeHeaders(jar),
    })) as unknown as InjectResult;
    // Provider failure is a REPORTED fact, not a route error.
    expect(res.statusCode).toBe(200);
    const report = res.json() as unknown as ProbeReport;
    const auth = report.checks.find((check) => check.id === 'authentication');
    expect(auth?.status).toBe('unproven');
    expect(auth?.detail).toContain('401');
    expect(report.allRolesPermitted).toBe(false);
    // Credential isolation through the route.
    expect(res.body).not.toContain(wrong);
    expect(res.body).not.toContain(expected);

    // With the correct credential in the environment: the probe passes.
    process.env[LITELLM_KEY_ENV_NAME] = expected;
    const fixed = (await server.inject({
      method: 'POST',
      url: '/api/v1/provider/probe',
      headers: probeHeaders(jar),
    })) as unknown as InjectResult;
    const fixedReport = fixed.json() as unknown as ProbeReport;
    expect(fixedReport.allRolesPermitted).toBe(true);
    expect(fixed.body).not.toContain(expected);
    await server.close();
  });
});
