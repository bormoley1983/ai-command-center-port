import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDatabase } from '../../src/server/db/database.js';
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
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const NOW = '2026-12-29T00:00:00.000Z';
async function build() {
  const app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app
    .statement(
      "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('P','/tmp/p',0,?,1)",
    )
    .run(NOW);
  app
    .statement(
      "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1,'default','T','','open',1,?,?)",
    )
    .run(NOW, NOW);
  app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g','awaiting_acceptance',7,?,?)",
    )
    .run(NOW, NOW);
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _r, reply) => {
    const m = mapErrorToEnvelope(error);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await createAccount(app, {
    username: 'owner',
    credential: await hashPassword('horse', {
      n: CALIBRATION_LADDER[0]!,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(runRoutes, { db: app });
  await server.ready();
  const jar = new Map<string, string>();
  const merge = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie'];
    const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    for (const e of list) {
      const [kv] = String(e).split(';');
      const i = kv!.indexOf('=');
      jar.set(kv!.slice(0, i).trim(), kv!.slice(i + 1).trim());
    }
  };
  merge(await server.inject({ method: 'GET', url: '/api/v1/session' }));
  merge(
    await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: 'horse' },
      headers: {
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      },
    }),
  );
  const headers = () => ({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') });
  return { app, server, headers };
}

describe('P04 review surface route', () => {
  it('unauthenticated 401; authenticated returns surface; stale pin 409 with read link', async () => {
    const { server, headers } = await build();
    expect((await server.inject({ method: 'GET', url: '/api/v1/runs/1/review' })).statusCode).toBe(
      401,
    );
    const ok = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/review?expectedStateVersion=7',
      headers: headers(),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().state).toBe('awaiting_acceptance');
    expect(ok.json().readLink).toBe('/api/v1/runs/1/review');
    const stale = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/review?expectedStateVersion=3',
      headers: headers(),
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: 'stale_version',
      readLink: '/api/v1/runs/1/review',
    });
    await server.close();
  });

  it('invalid expectedStateVersion and missing run are rejected', async () => {
    const { server, headers } = await build();
    const bad = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/review?expectedStateVersion=abc',
      headers: headers(),
    });
    expect(bad.statusCode).toBe(400);
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/review',
      headers: headers(),
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });
});
