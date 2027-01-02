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
import { agentsTeamsRoutes } from '../../src/server/routes/agents-teams.js';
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
  await server.register(agentsTeamsRoutes, { db: app });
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
  expect(login.statusCode).toBe(200);
  collect(login);
  const headers = (key = 'k1') => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    'content-type': 'application/json',
    'idempotency-key': key,
  });
  return { server, headers };
}
const agents = [{ id: 'a1', projectId: 'p1', archived: false, liveTasks: 0, access: ['read'] }];
describe('agents-teams routes', () => {
  it('guidance preview, team rejection, handoff idempotency, stale failure persisted', async () => {
    const { server, headers } = await build();
    const g = await server.inject({
      method: 'POST',
      url: '/api/agents-teams/guidance/preview',
      payload: { template: 'Hi {{card.title}}', card: { title: 'X' } },
      headers: headers(),
    });
    expect(JSON.parse(g.body).text).toBe('Hi X');
    const badTeam = await server.inject({
      method: 'POST',
      url: '/api/agents-teams/team/preview',
      payload: { mode: 'independent-review', reviewer: null },
      headers: headers(),
    });
    expect(badTeam.statusCode).toBeGreaterThanOrEqual(400);
    const payload = {
      sourceCard: 'c1',
      recipientId: 'a1',
      projectId: 'p1',
      agents,
      targetRevision: 1,
      currentRevision: 1,
      brief: 'go',
    };
    const h = await server.inject({
      method: 'POST',
      url: '/api/agents-teams/handoffs',
      payload,
      headers: headers('h1'),
    });
    expect(h.statusCode).toBe(201);
    const replay = await server.inject({
      method: 'POST',
      url: '/api/agents-teams/handoffs',
      payload,
      headers: headers('h1'),
    });
    expect(JSON.parse(replay.body).id).toBe(JSON.parse(h.body).id);
    const stale = await server.inject({
      method: 'POST',
      url: '/api/agents-teams/handoffs',
      payload: { ...payload, targetRevision: 1, currentRevision: 2 },
      headers: headers('h2'),
    });
    expect(stale.statusCode).toBeGreaterThanOrEqual(400);
    const list = await server.inject({
      method: 'GET',
      url: '/api/agents-teams/handoffs',
      headers: headers(),
    });
    expect(
      JSON.parse(list.body).handoffs.some(
        (x: { failure_reason?: string }) => x.failure_reason === 'stale-target',
      ),
    ).toBe(true);
  });
});
