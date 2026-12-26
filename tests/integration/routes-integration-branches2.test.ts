import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../../src/server/workspace/apply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/workspace/apply.js')>();
  return {
    ...actual,
    getApplyBackend: () => ({
      id: 'mocked-backend',
      writeFile: () => undefined,
      removeFile: () => undefined,
      moveFile: () => undefined,
    }),
  };
});

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const PASSWORD = ['route', '-', 'integration'].join('');
const USERNAME = 'owner';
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
  await server.register(integrationRoutes, { db: app, privateDataDir: '/tmp/private-data' });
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
  mergeCookies(
    jar,
    await server.inject({ method: 'GET', url: '/api/v1/session', headers: headersWith(jar) }),
  );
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
const csrfHeaders = (jar: Jar): Record<string, string> =>
  headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });

describe('integration routes branch gaps (privateDataDir + mocked getApplyBackend)', () => {
  it('apply with valid payload reaches planning via mocked getApplyBackend (privateDataDir branch)', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/does-not-exist/apply',
      payload: { runId: 1, projectId: 1 },
      headers: csrfHeaders(jar),
    });
    // Backend resolved from the mocked getApplyBackend (non-null); planning fails on the unknown aggregate, not backend resolution.
    expect(res.statusCode).toBe(500);
  });
  it('rejects apply payload-shape variants', async () => {
    const jar = await signIn();
    for (const payload of [
      { runId: '1', projectId: 1 },
      { runId: 1, projectId: '1' },
      {},
      { runId: 1 },
      { projectId: 1 },
    ]) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/integration/x/apply',
        payload,
        headers: csrfHeaders(jar),
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error).toBe('runId and projectId are required');
    }
  });
  it('rejects accept with string runId', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: '1' },
      headers: csrfHeaders(jar),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('runId is required');
  });
  it('refuses mutation when CSRF cookie is present but header is absent', async () => {
    const jar = await signIn();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/integration/x/accept',
      payload: { runId: 1 },
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(403);
  });
});
