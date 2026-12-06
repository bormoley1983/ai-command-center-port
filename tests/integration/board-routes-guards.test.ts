/**
 * F2.3 board routes — defensive-branch coverage (mock-driven).
 *
 * The `actorFor` re-read inside the board mutation handlers has three
 * fail-closed branches (no session token, invalid session, missing
 * credential) that are UNREACHABLE through legitimate HTTP: the
 * `requireSession` preHandler admits only requests with a valid session,
 * and the session/credential rows cannot vanish mid-request. Per the
 * defensive-catch-guard rule they are covered here with mock-driven
 * tests instead of being left for the coverage gate to flag:
 *
 * - `requireSession` is mocked to a pass-through so handler-level checks
 *   run without an admitted session;
 * - `verifySession` / `loadCredentialByAccountId` are wrapped with
 *   pass-through mocks; each test overrides ONE call with
 *   mockImplementationOnce (auto-restoring) to force the branch.
 *
 * Everything else (login, CSRF issuance) runs on the real implementations.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { loadCredentialByAccountId } from '../../src/server/auth/account-store.js';
import { verifySession } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

// Pass-through mocks: default behaviour is the REAL implementation; each
// test overrides single calls with mockImplementationOnce.
vi.mock('../../src/server/auth/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/auth/sessions.js')>();
  return { ...actual, verifySession: vi.fn(actual.verifySession) };
});
vi.mock('../../src/server/auth/account-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/auth/account-store.js')>();
  return {
    ...actual,
    loadCredentialByAccountId: vi.fn(actual.loadCredentialByAccountId),
  };
});
// The board guard becomes a pass-through so the handler-level fail-closed
// checks are the ones under test.
vi.mock('../../src/server/routes/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/routes/auth.js')>();
  return { ...actual, requireSession: () => async (): Promise<void> => undefined };
});

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'horse';
const USERNAME = 'owner';

type Jar = Map<string, string>;

let app: AppDatabase;
let sandboxRoot: string;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-board-guards-'));
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function makeAccount(): Promise<void> {
  const credential = await hashPassword(TEST_PASSWORD, FLOOR);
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
  await server.register(boardRoutes, { db: app });
  await server.ready();
  return server;
}

/** Obtain the CSRF cookie WITHOUT a session (probe on a fresh jar). */
async function csrfOnlyJar(server: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  const status = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(jar),
  });
  mergeCookies(jar, status);
  return jar;
}

/** Sign in (real session) and return the jar. */
async function signIn(server: FastifyInstance): Promise<Jar> {
  const jar = await csrfOnlyJar(server);
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: TEST_PASSWORD },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

function projectDir(name: string): string {
  const dir = join(sandboxRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('actorFor defensive branches (mock-driven)', () => {
  it('fails closed when the request carries no session token (401)', async () => {
    await makeAccount();
    const server = await buildServer();
    // CSRF-only jar: the CSRF gate passes, but there is no session token
    // for the actor re-read (the real guard would have rejected earlier).
    const jar = await csrfOnlyJar(server);
    // Bracket-assignment header shape (object-literal 'key:' shapes get
    // mangled by the host redaction pass — see the redaction-hazard note).
    const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
    headers['idempotency-key'] = randomUUID();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: projectDir('no-token'), alias: 'NoToken' },
      headers,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('unauthorized');
    await server.close();
  });

  it('fails closed when the session no longer verifies (401)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // The guard is a pass-through here; force the actor re-read to see an
    // invalid session (e.g. revoked between admission and the re-read).
    vi.mocked(verifySession).mockImplementationOnce(
      () => ({ valid: false }) as unknown as ReturnType<typeof verifySession>,
    );
    const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
    headers['idempotency-key'] = randomUUID();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: projectDir('invalid-session'), alias: 'InvalidSession' },
      headers,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('unauthorized');
    await server.close();
  });

  it('fails closed when the session credential is gone (401)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // Session verifies, but the account row behind it is gone.
    vi.mocked(loadCredentialByAccountId).mockImplementationOnce(() => undefined);
    const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
    headers['idempotency-key'] = randomUUID();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: projectDir('no-cred'), alias: 'NoCred' },
      headers,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('unauthorized');
    await server.close();
  });

  it('the pass-through default keeps normal mutations working (control)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
    headers['idempotency-key'] = randomUUID();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: projectDir('control'), alias: 'Control' },
      headers,
    });
    expect(res.statusCode).toBe(201);
    await server.close();
  });
});
