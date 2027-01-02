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
import { hostRoutes } from '../../src/server/routes/host.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { VERSION } from '../../src/server/version.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());
async function build(overrides: Record<string, unknown> = {}) {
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
  await server.register(hostRoutes, { db: app, ...overrides });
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
  return {
    server,
    headers: () => ({ cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }),
  };
}
describe('host routes (S17, R1 gated)', () => {
  it('requires auth and reports loopback-only, LAN disabled, no host actions', async () => {
    const { server, headers } = await build();
    expect((await server.inject({ method: 'GET', url: '/api/v1/host/status' })).statusCode).toBe(
      401,
    );
    expect((await server.inject({ method: 'GET', url: '/api/v1/host/releases' })).statusCode).toBe(
      401,
    );
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/host/status',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const h = (JSON.parse(res.body) as { host: Record<string, unknown> }).host;
    expect(h.loopbackOnly).toBe(true);
    expect(h.lanEnabled).toBe(false);
    expect(h.hostActionsAvailable).toBe(false);
    expect(h.version).toBe(VERSION);
    const unavailable = h.unavailableActions as Array<{ id: string; reason: string }>;
    expect(unavailable.map((a) => a.id)).toContain('restart-service');
    expect(unavailable.every((a) => a.reason.length > 20)).toBe(true);
    expect(h.limitations as string[]).toContain(
      'LAN access is not enabled (R1); the server binds to loopback only.',
    );
  });
  it('serves dated, read-only release history whose newest entry matches VERSION', async () => {
    const { server, headers } = await build();
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/host/releases',
      headers: headers(),
    });
    const releases = (
      JSON.parse(res.body) as {
        releases: Array<{ version: string; date: string; notes: string[] }>;
      }
    ).releases;
    expect(releases.length).toBeGreaterThanOrEqual(1);
    expect(releases[0]?.version).toBe(VERSION);
    expect(releases[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(releases[0]?.notes.length).toBeGreaterThan(0);
    // Read-only: no mutation route exists.
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/releases',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/host/restart',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe('host routes version pinning', () => {
  it('keeps pinned 0.1.0 distinct from an unpinned current version', async () => {
    const { server, headers } = await build({ version: '0.2.0', today: () => '2027-02-01' });
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/host/releases',
      headers: headers(),
    });
    const releases = (
      JSON.parse(res.body) as { releases: Array<{ version: string; date: string }> }
    ).releases;
    expect(releases[0]).toEqual({ version: '0.2.0', date: '2027-02-01', notes: expect.any(Array) });
    expect(releases[1]).toMatchObject({ version: '0.1.0', date: '2027-01-02' });
    expect(new Set(releases.map((r) => r.version)).size).toBe(releases.length);
  });
  it('gives platform-specific restart guidance (not the old generic sentence)', async () => {
    const { server, headers } = await build();
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/host/status',
      headers: headers(),
    });
    const h = (
      JSON.parse(res.body) as {
        host: { platform: string; unavailableActions: Array<{ id: string; reason: string }> };
      }
    ).host;
    const restart = h.unavailableActions.find((a) => a.id === 'restart-service')!;
    expect(restart.reason).not.toBe(
      'Host process control is not exposed over HTTP; use the local service controls on this machine. LAN/host control requires explicit R1 enablement, which is not enabled.',
    );
    if (process.platform === 'win32') {
      expect(restart.reason).toMatch(/services\.msc|sc\.exe/i);
    }
    if (process.platform === 'linux') {
      expect(restart.reason).toMatch(/systemctl/i);
    }
    if (process.platform === 'darwin') {
      expect(restart.reason).toMatch(/launchctl/i);
    }
  });
});

describe('host routes default date', () => {
  it('dates an unpinned current entry with the default today()', async () => {
    const { server, headers } = await build({ version: '9.9.9' });
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/host/releases',
      headers: headers(),
    });
    const releases = (
      JSON.parse(res.body) as { releases: Array<{ version: string; date: string }> }
    ).releases;
    expect(releases[0].version).toBe('9.9.9');
    expect(releases[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
