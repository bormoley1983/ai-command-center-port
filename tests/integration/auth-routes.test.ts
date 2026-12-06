/**
 * F1 auth routes integration tests (tests/integration/auth-routes.test.ts).
 *
 * Exercises the full HTTP contract through fastify.inject against a test
 * server wired like production (cookie plugin + error handler + auth
 * routes over a real migrated database):
 *
 * - GET  /api/v1/session: no_account / anonymous / authenticated, CSRF
 *   cookie issuance + reuse, stale-cookie cleanup
 * - POST /api/v1/session: CSRF gating (403), generic credential failures
 *   (identical envelopes for unknown account and wrong password),
 *   successful login + session cookie flags, rate limiting (per account
 *   5/min, host-wide), success resetting the account window, body
 *   validation (400)
 * - DELETE /api/v1/session: CSRF gating, 401 without a valid session,
 *   204 + row destruction + cookie clearing, expired-session rejection
 * - requireSession guard for protected routes (F2 preview)
 * - every error response carries the F0 envelope shape
 *
 * Credential material is REAL (the route verifies with scrypt) at the
 * calibration floor for speed; clocks are injected, so expiry behavior is
 * deterministic (no sleeps).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
import { authRoutes, requireSession } from '../../src/server/routes/auth.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import {
  ABSOLUTE_EXPIRY_MS,
  IDLE_EXPIRY_MS,
  SESSION_COOKIE_NAME,
} from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'horse';
const BASE_TIME = Date.parse('2026-12-06T00:00:00.000Z');

type Jar = Map<string, string>;

/** The response subset the assertions use — keeps the helpers typed
 *  without importing fastify's transitive light-my-request types. */
interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});

afterEach(() => {
  app.close();
});

/** Create the single account with a real floor-parameter hash. */
async function makeAccount(username = 'owner'): Promise<number> {
  const credential = await hashPassword(TEST_PASSWORD, FLOOR);
  return createAccount(app, { username, credential });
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
      jar.delete(name); // cleared cookie
    } else {
      jar.set(name, value);
    }
  }
}

function cookieHeader(jar: Jar): string | undefined {
  const parts = [...jar.entries()].map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? parts.join('; ') : undefined;
}

function headersWith(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const cookieValue = cookieHeader(jar);
  return cookieValue === undefined ? extra : { cookie: cookieValue, ...extra };
}

interface BuildOptions {
  rateLimiter?: LoginRateLimiter;
  sessionDeps?: { now: () => Date };
  protectedRoute?: boolean;
}

async function buildServer(options: BuildOptions = {}): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  // Error handler BEFORE route registration (F0 ordering rule).
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: options.rateLimiter ?? new LoginRateLimiter(),
    cookieSecure: false,
    sessionDeps: options.sessionDeps,
  });
  if (options.protectedRoute === true) {
    server.get(
      '/api/v1/protected',
      { preHandler: requireSession(app, options.sessionDeps) },
      async () => ({ ok: true }),
    );
  }
  await server.ready();
  return server;
}

/** GET the status probe, merging any cookies into the jar. */
async function statusGet(server: FastifyInstance, jar: Jar): Promise<InjectResult> {
  const res = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(jar),
  });
  mergeCookies(jar, res);
  return res;
}

/** Login attempt with the jar's CSRF cookie echoed in the header. */
async function loginPost(
  server: FastifyInstance,
  jar: Jar,
  body: { username: string; password: string },
  options: { csrf?: boolean } = {},
): Promise<InjectResult> {
  const useCsrf = options.csrf !== false;
  const extra: Record<string, string> = {};
  if (useCsrf) {
    extra['x-csrf-token'] = jar.get(CSRF_COOKIE_NAME) ?? '';
  }
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: body,
    headers: headersWith(jar, extra),
  });
  mergeCookies(jar, res);
  return res;
}

function expectEnvelope(
  res: { statusCode: number; json: () => Record<string, unknown> },
  expected: { status: number; code: string; message: string },
): void {
  expect(res.statusCode).toBe(expected.status);
  const body = res.json();
  expect(body.code).toBe(expected.code);
  expect(body.message).toBe(expected.message);
  expect(typeof body.correlationId).toBe('string');
  expect((body.correlationId as string).length).toBeGreaterThan(0);
  expect(body.retryable).toBe(false);
}

function setCookieList(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie'];
  if (raw === undefined) {
    return [];
  }
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

describe('GET /api/v1/session', () => {
  it('reports no_account and issues the CSRF cookie on a fresh install', async () => {
    const server = await buildServer();
    const jar: Jar = new Map();
    const res = await statusGet(server, jar);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'no_account' });
    expect(jar.has(CSRF_COOKIE_NAME)).toBe(true);
    expect((res.json() as { csrfToken: string }).csrfToken).toBe(jar.get(CSRF_COOKIE_NAME));
    // The CSRF cookie must be JS-readable (not HttpOnly) for double-submit.
    const csrfCookie = setCookieList(res).find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`));
    expect(csrfCookie).toBeDefined();
    expect(csrfCookie).not.toMatch(/HttpOnly/i);
    expect(csrfCookie).toMatch(/SameSite=Strict/i);
    await server.close();
  });

  it('reuses an existing CSRF cookie instead of reissuing', async () => {
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);
    const first = jar.get(CSRF_COOKIE_NAME);

    const res = await statusGet(server, jar);
    expect(setCookieList(res).some((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))).toBe(false);
    expect((res.json() as { csrfToken: string }).csrfToken).toBe(first);
    await server.close();
  });

  it('reports anonymous once an account exists, authenticated with a valid session', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();

    const anonymous = await statusGet(server, jar);
    expect(anonymous.json()).toMatchObject({ status: 'anonymous' });

    const login = await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    expect(login.statusCode).toBe(200);

    const authenticated = await statusGet(server, jar);
    expect(authenticated.json()).toMatchObject({ status: 'authenticated', username: 'owner' });
    await server.close();
  });

  it('clears a stale session cookie and reports anonymous', async () => {
    let nowMs = BASE_TIME;
    await makeAccount();
    const server = await buildServer({ sessionDeps: { now: (): Date => new Date(nowMs) } });
    const jar: Jar = new Map();
    await statusGet(server, jar);
    await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(true);

    // Past the idle window: the probe clears the cookie.
    nowMs = BASE_TIME + IDLE_EXPIRY_MS + 1000;
    const res = await statusGet(server, jar);
    expect(res.json()).toMatchObject({ status: 'anonymous' });
    const cleared = setCookieList(res).find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(cleared).toBeDefined();
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/i);
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(false);
    await server.close();
  });
});

describe('POST /api/v1/session (login)', () => {
  it('rejects mutations without a valid CSRF pair (403 envelope)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();

    // No CSRF cookie and no header at all.
    const noCookies = await loginPost(
      server,
      new Map(),
      { username: 'owner', password: TEST_PASSWORD },
      { csrf: false },
    );
    expectEnvelope(noCookies, {
      status: 403,
      code: 'forbidden',
      message: 'CSRF token missing or invalid. Reload the page and retry.',
    });

    // Cookie present but header missing.
    const noHeader = new Map(jar);
    await statusGet(server, noHeader);
    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: TEST_PASSWORD },
      headers: headersWith(noHeader),
    });
    expectEnvelope(missing, {
      status: 403,
      code: 'forbidden',
      message: 'CSRF token missing or invalid. Reload the page and retry.',
    });

    // Header present but not matching the cookie.
    const mismatched = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: TEST_PASSWORD },
      headers: headersWith(noHeader, { 'x-csrf-token': 'not-the-token' }),
    });
    expectEnvelope(mismatched, {
      status: 403,
      code: 'forbidden',
      message: 'CSRF token missing or invalid. Reload the page and retry.',
    });
    await server.close();
  });

  it('returns the same generic envelope for wrong password and unknown account', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    const wrongPassword = await loginPost(server, jar, {
      username: 'owner',
      password: 'wrong-pw',
    });
    const unknownAccount = await loginPost(server, jar, {
      username: 'nobody',
      password: TEST_PASSWORD,
    });

    for (const res of [wrongPassword, unknownAccount]) {
      expectEnvelope(res, {
        status: 401,
        code: 'unauthorized',
        message: 'Invalid username or password',
      });
    }
    // Identical shape: no account-existence signal in code or message.
    expect(wrongPassword.json().code).toBe(unknownAccount.json().code);
    expect(wrongPassword.json().message).toBe(unknownAccount.json().message);
    await server.close();
  });

  it('issues a SameSite=Strict HttpOnly session cookie on success', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    const res = await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'authenticated', username: 'owner' });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(true);

    const sessionCookie = setCookieList(res).find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/SameSite=Strict/i);
    expect(sessionCookie).toMatch(/Path=\//);
    expect(sessionCookie).toMatch(new RegExp(`Max-Age=${Math.floor(ABSOLUTE_EXPIRY_MS / 1000)}`));
    await server.close();
  });

  it('rate-limits after 5 failures per account and resets on success', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    // Five wrong attempts: all generic 401s.
    for (let i = 0; i < 5; i += 1) {
      const res = await loginPost(server, jar, { username: 'owner', password: 'wrong-pw' });
      expect(res.statusCode).toBe(401);
    }
    // The sixth is blocked with Retry-After.
    const blocked = await loginPost(server, jar, { username: 'owner', password: 'wrong-pw' });
    expectEnvelope(blocked, {
      status: 429,
      code: 'too_many_requests',
      message: 'Too many sign-in attempts. Wait before trying again.',
    });
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    // A fresh server (new limiter) proves the success path resets the window:
    // 4 failures + a success + 4 more failures stay allowed.
    const server2 = await buildServer();
    const jar2: Jar = new Map();
    await statusGet(server2, jar2);
    for (let i = 0; i < 4; i += 1) {
      await loginPost(server2, jar2, { username: 'owner', password: 'wrong-pw' });
    }
    const ok = await loginPost(server2, jar2, { username: 'owner', password: TEST_PASSWORD });
    expect(ok.statusCode).toBe(200);
    for (let i = 0; i < 4; i += 1) {
      const res = await loginPost(server2, jar2, { username: 'owner', password: 'wrong-pw' });
      expect(res.statusCode).toBe(401);
    }
    await server.close();
    await server2.close();
  });

  it('enforces the host-wide window across usernames', async () => {
    await makeAccount();
    const server = await buildServer({
      rateLimiter: new LoginRateLimiter({ hostWideMax: 3 }),
    });
    const jar: Jar = new Map();
    await statusGet(server, jar);

    for (const username of ['user1', 'user2', 'user3']) {
      const res = await loginPost(server, jar, { username, password: 'wrong-pw' });
      expect(res.statusCode).toBe(401);
    }
    // Host-wide budget exhausted: even a fresh username is blocked.
    const blocked = await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    expect(blocked.statusCode).toBe(429);
    await server.close();
  });

  it('bounds concurrent sign-in attempts (reservations hold capacity mid-verification)', async () => {
    await makeAccount();
    // F1 review finding 2: with perAccountMax 2, of four SIMULTANEOUS
    // wrong attempts at most two may reach scrypt — the others are
    // refused with 429 while the first two verifications are still in
    // flight (their reservations hold the capacity). Without
    // reservations all four would pass the pre-check and hash.
    const server = await buildServer({
      rateLimiter: new LoginRateLimiter({ perAccountMax: 2 }),
    });
    const jar: Jar = new Map();
    await statusGet(server, jar);

    const responses = await Promise.all([
      loginPost(server, jar, { username: 'owner', password: 'wrong-pw' }),
      loginPost(server, jar, { username: 'owner', password: 'wrong-pw' }),
      loginPost(server, jar, { username: 'owner', password: 'wrong-pw' }),
      loginPost(server, jar, { username: 'owner', password: 'wrong-pw' }),
    ]);
    const hashed = responses.filter((res) => res.statusCode === 401);
    const refused = responses.filter((res) => res.statusCode === 429);
    expect(hashed).toHaveLength(2);
    expect(refused).toHaveLength(2);
    for (const res of refused) {
      expect(res.headers['retry-after']).toBeDefined();
    }
    await server.close();
  });

  it('rejects malformed login bodies with the 400 envelope', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner' }, // password missing
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.code).toBe('bad_request');
    expect(typeof body.correlationId).toBe('string');
    await server.close();
  });

  it('rejects bodies over the shared login API caps with the 400 envelope', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    // The caps are the shared contract with the host commands
    // (MAX_USERNAME_LENGTH / MAX_ENTRY_LENGTH in credentials.ts, F1
    // review finding 1): over-cap bodies never reach the scrypt path.
    const tooLongUsername = await loginPost(server, jar, {
      username: 'x'.repeat(65),
      password: TEST_PASSWORD,
    });
    expect(tooLongUsername.statusCode).toBe(400);

    const tooLongSecret = await loginPost(server, jar, {
      username: 'owner',
      password: 'x'.repeat(1025),
    });
    expect(tooLongSecret.statusCode).toBe(400);

    // AT the caps the schema accepts: the over-cap username is simply
    // unknown (generic 401), proving the bound — not a rejection — is
    // what stopped the larger values.
    const atCapUsername = await loginPost(server, jar, {
      username: 'x'.repeat(64),
      password: TEST_PASSWORD,
    });
    expect(atCapUsername.statusCode).toBe(401);
    await server.close();
  });
});

describe('DELETE /api/v1/session (logout)', () => {
  it('requires CSRF and a valid session', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);

    // No session cookie: 401.
    const noSession = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expectEnvelope(noSession, {
      status: 401,
      code: 'unauthorized',
      message: 'Authentication required. Sign in again.',
    });

    // No CSRF header: 403.
    const login = await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    expect(login.statusCode).toBe(200);
    const noCsrf = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersWith(jar),
    });
    expectEnvelope(noCsrf, {
      status: 403,
      code: 'forbidden',
      message: 'CSRF token missing or invalid. Reload the page and retry.',
    });
    await server.close();
  });

  it('destroys the session row, clears the cookie and ends at anonymous', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar: Jar = new Map();
    await statusGet(server, jar);
    await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });

    const res = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    mergeCookies(jar, res);
    expect(res.statusCode).toBe(204);
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(false);

    const count = app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM sessions').get()!;
    expect(count.c).toBe(0);

    const after = await statusGet(server, jar);
    expect(after.json()).toMatchObject({ status: 'anonymous' });
    await server.close();
  });

  it('rejects logout with an expired session and clears the cookie', async () => {
    let nowMs = BASE_TIME;
    await makeAccount();
    const server = await buildServer({ sessionDeps: { now: (): Date => new Date(nowMs) } });
    const jar: Jar = new Map();
    await statusGet(server, jar);
    await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });

    nowMs = BASE_TIME + IDLE_EXPIRY_MS + 1000;
    const res = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    mergeCookies(jar, res);
    expectEnvelope(res, {
      status: 401,
      code: 'unauthorized',
      message: 'Authentication required. Sign in again.',
    });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(false);
    await server.close();
  });
});

describe('requireSession guard (F2 preview)', () => {
  it('admits only requests with a valid session', async () => {
    await makeAccount();
    const server = await buildServer({ protectedRoute: true });
    const jar: Jar = new Map();

    const denied = await server.inject({ method: 'GET', url: '/api/v1/protected' });
    expectEnvelope(denied, {
      status: 401,
      code: 'unauthorized',
      message: 'Authentication required. Sign in again.',
    });

    await statusGet(server, jar);
    await loginPost(server, jar, { username: 'owner', password: TEST_PASSWORD });
    const allowed = await server.inject({
      method: 'GET',
      url: '/api/v1/protected',
      headers: headersWith(jar),
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ ok: true });
    await server.close();
  });
});
