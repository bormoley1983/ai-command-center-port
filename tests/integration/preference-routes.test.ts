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
import { preferenceRoutes } from '../../src/server/routes/preferences.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerProject } from '../../src/server/workspace/registration.js';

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
  await server.register(preferenceRoutes, { db: app });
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
describe('preference routes', () => {
  it('unauthenticated is 401; CRUD + preview + appearance', async () => {
    const { server, headers } = await build();
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/preferences/saved-replies' })).statusCode,
    ).toBe(401);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/preferences/saved-replies',
      headers: headers(),
      payload: { name: 'Greet', text: 'Hello there' },
    });
    expect(created.statusCode).toBe(201);
    const id = (JSON.parse(created.body) as { savedReply: { id: number } }).savedReply.id;
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/preferences/saved-replies',
          headers: headers(),
          payload: { name: 'greet', text: 'dup' },
        })
      ).statusCode,
    ).toBe(409);
    const preview = await server.inject({
      method: 'POST',
      url: `/api/v1/preferences/saved-replies/${id}/preview`,
      headers: headers(),
      payload: { draft: 'Hi ', cursor: 3, destination: { projectId: 1, cardId: 2 } },
    });
    const p = (
      JSON.parse(preview.body) as {
        preview: { text: string; authorizes: boolean; destination: unknown };
      }
    ).preview;
    expect(p.text).toBe('Hi Hello there');
    expect(p.authorizes).toBe(false);
    expect(p.destination).toEqual({ projectId: 1, cardId: 2 });
    const profile = await server.inject({
      method: 'PUT',
      url: '/api/v1/preferences/profile',
      headers: headers(),
      payload: { displayName: 'Ada', colorChoice: 'high-contrast' },
    });
    expect(
      (JSON.parse(profile.body) as { profile: { colorChoice: string } }).profile.colorChoice,
    ).toBe('high-contrast');
    const bad = await server.inject({
      method: 'PUT',
      url: '/api/v1/preferences/profile',
      headers: headers(),
      payload: { portrait: 'data:image/gif;base64,AA==' },
    });
    expect(bad.statusCode).toBe(400);
    const project = registerProject(
      app,
      { path: mkdtempSync(join(tmpdir(), 'd7-')), alias: 'p' },
      { actor: 'owner' },
    );
    const appRes = await server.inject({
      method: 'PUT',
      url: `/api/v1/preferences/projects/${project.id}/appearance`,
      headers: headers(),
      payload: { theme: 'light' },
    });
    expect((JSON.parse(appRes.body) as { appearance: { theme: string } }).appearance.theme).toBe(
      'light',
    );
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: `/api/v1/preferences/saved-replies/${id}`,
          headers: (() => {
            const h = headers();
            return { cookie: h.cookie, 'x-csrf-token': h['x-csrf-token'] };
          })(),
        })
      ).statusCode,
    ).toBe(204);
  });
});

describe('preference route update and preview defaults', () => {
  it('updates a reply, previews with defaults, and restores project appearance', async () => {
    const { server, headers } = await build();
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/preferences/saved-replies',
      headers: headers(),
      payload: { name: 'Greet', text: 'Hello' },
    });
    const id = (JSON.parse(created.body) as { savedReply: { id: number } }).savedReply.id;
    const updated = await server.inject({
      method: 'PUT',
      url: `/api/v1/preferences/saved-replies/${id}`,
      headers: headers(),
      payload: { name: 'Greet2', text: 'Hi', buttonLabel: 'Hey' },
    });
    expect((JSON.parse(updated.body) as { savedReply: { text: string } }).savedReply.text).toBe(
      'Hi',
    );
    const preview = await server.inject({
      method: 'POST',
      url: `/api/v1/preferences/saved-replies/${id}/preview`,
      headers: headers(),
      payload: {},
    });
    const p = (JSON.parse(preview.body) as { preview: { text: string; destination: unknown } })
      .preview;
    expect(p.text).toBe('Hi');
    expect(p.destination).toBeNull();
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: '/api/v1/preferences/saved-replies/abc',
          headers: headers(),
        })
      ).statusCode,
    ).toBe(400);
    const project = registerProject(
      app,
      { path: mkdtempSync(join(tmpdir(), 'd7-')), alias: 'p' },
      { actor: 'owner' },
    );
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/preferences/projects/${project.id}/appearance`,
          headers: headers(),
        })
      ).statusCode,
    ).toBe(200);
    const restoreHeaders = headers();
    delete (restoreHeaders as Record<string, unknown>)['content-type'];
    const restored = await server.inject({
      method: 'POST',
      url: `/api/v1/preferences/projects/${project.id}/appearance/restore-default`,
      headers: restoreHeaders,
    });
    expect((JSON.parse(restored.body) as { appearance: { theme: string } }).appearance.theme).toBe(
      'default',
    );
  });
});

describe('preference route edges', () => {
  it('GETs, restore, invalid ids, CSRF and preview-not-found', async () => {
    const { server, headers } = await build();
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/preferences/profile',
          headers: headers(),
        })
      ).statusCode,
    ).toBe(200);
    const postHeaders = headers();
    delete (postHeaders as Record<string, unknown>)['content-type'];
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/preferences/profile/restore-default',
          headers: postHeaders,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/preferences/projects/abc/appearance',
          headers: headers(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/preferences/saved-replies/99/preview',
          headers: headers(),
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    const noCsrf = headers();
    delete (noCsrf as Record<string, unknown>)['x-csrf-token'];
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/preferences/saved-replies',
          headers: noCsrf,
          payload: { name: 'a', text: 'b' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/v1/preferences/projects/1/appearance',
          headers: headers(),
          payload: { theme: 'neon' },
        })
      ).statusCode,
    ).toBe(400);
  });
});
