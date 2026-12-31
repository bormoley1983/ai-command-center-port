import { describe, expect, it, beforeEach, afterEach } from 'vitest';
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
import { authRoutes } from '../../src/server/routes/auth.js';
import { lifecycleRoutes } from '../../src/server/routes/lifecycle.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());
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
  await server.register(lifecycleRoutes, { db: app });
  await server.ready();
  const jar = new Map<string, string>();
  const collect = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie'];
    for (const e of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
      const [kv] = e.split(';');
      jar.set(kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1));
    }
  };
  const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
  collect(probe);
  const csrf = (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-csrf-token': csrf },
  });
  if (login.statusCode !== 200) {
    throw new Error(`login ${login.statusCode}`);
  }
  collect(login);
  const headers = () => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    'content-type': 'application/json',
  });
  return { server, headers };
}

describe('lifecycle routes (D6c)', () => {
  it('requires confirmation and loopback for drain; detach and last-safe-screen work', async () => {
    const { server, headers } = await build();
    const unconfirmed = await server.inject({
      method: 'POST',
      url: '/api/v1/host/drain',
      headers: headers(),
      payload: {},
    });
    expect(unconfirmed.statusCode).toBe(400);
    const drain = await server.inject({
      method: 'POST',
      url: '/api/v1/host/drain',
      remoteAddress: '10.0.0.9',
      headers: headers(),
      payload: { confirm: true },
    });
    expect(drain.statusCode).toBe(403);
    const ok = await server.inject({
      method: 'POST',
      url: '/api/v1/host/drain',
      remoteAddress: '127.0.0.1',
      headers: headers(),
      payload: { confirm: true, reason: 'stop' },
    });
    expect(ok.statusCode).toBe(201);
    const work = await server.inject({
      method: 'GET',
      url: '/api/v1/host/active-work',
      headers: headers(),
    });
    expect((JSON.parse(work.body) as { draining: boolean }).draining).toBe(true);
    const detach = await server.inject({
      method: 'POST',
      url: '/api/v1/host/viewer-detach',
      headers: headers(),
      payload: {},
    });
    expect(detach.statusCode).toBe(200);
    const screen = await server.inject({
      method: 'PUT',
      url: '/api/v1/host/last-safe-screen',
      headers: headers(),
      payload: { screen: 'metrics' },
    });
    expect(screen.statusCode).toBe(200);
    const drainId = (JSON.parse(ok.body) as { drain: { id: number } }).drain.id;
    const fetched = await server.inject({
      method: 'GET',
      url: `/api/v1/host/drain/${String(drainId)}`,
      headers: headers(),
    });
    expect(fetched.statusCode).toBe(200);
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/host/drain/9999', headers: headers() }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/v1/host/last-safe-screen',
          headers: headers(),
          payload: { screen: '' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/host/drain/${String(drainId)}/confirm-shutdown`,
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/drain/9999/reconcile',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/drain/9999/confirm-shutdown',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/drain/9999/release-gate',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/host/drain/${String(drainId)}/release-gate`,
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/host/active-work' })).statusCode,
    ).toBe(401);
    expect(
      (await server.inject({ method: 'POST', url: '/api/v1/host/drain', headers: headers() }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/drain',
          headers: headers(),
          payload: { confirm: true, reason: '  ' },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/v1/host/last-safe-screen',
          headers: headers(),
          payload: { screen: 'x'.repeat(129) },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/v1/host/last-safe-screen',
          headers: headers(),
          payload: { screen: 42 },
        })
      ).statusCode,
    ).toBe(400);
    await server.close();
  });
});
