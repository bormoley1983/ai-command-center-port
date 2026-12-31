import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { createCard, updateCard } from '../../src/server/board/cards.js';
import { appendEntry } from '../../src/server/conversation/store.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'horse';
const USERNAME = 'owner';
const NOW = (): Date => new Date('2026-12-15T00:00:00.000Z');
type Jar = Map<string, string>;
let app: AppDatabase;
let root: string;
let seq = 0;
beforeEach(async () => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-archive-routes-'));
  seq = 0;
  createAccount(app, { username: USERNAME, credential: await hashPassword(TEST_PASSWORD, FLOOR) });
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});
function register(): number {
  seq += 1;
  const dir = join(root, `p${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `p-${seq}` }, { actor: USERNAME, now: NOW }).id;
}
async function build(database: AppDatabase): Promise<FastifyInstance> {
  const s = Fastify({ logger: false });
  await s.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  s.setErrorHandler((e, _r, reply) => {
    const m = mapErrorToEnvelope(e);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await s.register(authRoutes, {
    db: database,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await s.register(boardRoutes, { db: database, now: NOW });
  await s.ready();
  return s;
}
function merge(jar: Jar, res: { headers: Record<string, unknown> }): void {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const e of list) {
    const [first] = String(e).split(';');
    const eq = first!.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const n = first!.slice(0, eq).trim();
    const v = first!.slice(eq + 1).trim();
    if (!v) {
      jar.delete(n);
    } else {
      jar.set(n, v);
    }
  }
}
async function signIn(s: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  const hdrs = (): Record<string, string> => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
  });
  merge(jar, await s.inject({ method: 'GET', url: '/api/v1/session', headers: hdrs() }));
  const login = await s.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: TEST_PASSWORD },
    headers: { ...hdrs(), 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' },
  });
  merge(jar, login);
  expect(login.statusCode).toBe(200);
  return jar;
}
function mut(jar: Jar, key: string): Record<string, string> {
  return {
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    'idempotency-key': key,
  };
}
function doneCard(pid: number): number {
  const c = createCard(
    app,
    { projectId: pid, title: 'HTTP archived' },
    { actor: USERNAME, now: NOW },
  );
  updateCard(
    app,
    c.id,
    { status: 'in_progress', expectedRevision: 1 },
    { actor: USERNAME, now: NOW },
  );
  updateCard(app, c.id, { status: 'done', expectedRevision: 2 }, { actor: USERNAME, now: NOW });
  return c.id;
}

describe('D6a archive routes', () => {
  it('requires session, archives, searches conversation-only text and restores', async () => {
    const server = await build(app);
    const pid = register();
    const id = doneCard(pid);
    appendEntry(
      app,
      {
        projectId: pid,
        cardId: id,
        kind: 'agent',
        body: 'reply-only phrase quixotic',
        clientIntent: 'x1',
      },
      { actor: USERNAME, now: NOW },
    );
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/archive/search?q=quixotic' })).statusCode,
    ).toBe(401);
    const jar = await signIn(server);
    const arch = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${id}/archive`,
      headers: mut(jar, 'k1'),
      payload: { expectedRevision: 3 },
    });
    expect(arch.statusCode).toBe(200);
    expect(arch.json().archived.archiveRevision).toBe(4);
    const search = await server.inject({
      method: 'GET',
      url: `/api/v1/archive/search?q=quixotic&projectId=${pid}`,
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(search.json().search.hits).toHaveLength(1);
    expect(search.json().search.hits[0].matchedIn).toBe('conversation');
    const restored = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${id}/restore`,
      headers: mut(jar, 'k2'),
      payload: { expectedRevision: 4, archiveRevision: 4, proposedArea: 'reopened' },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().restored.status).toBe('open');
    await server.close();
  });
  it('persists archive across a file-backed restart (single visible copy)', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'acc-archive-db-'));
    const dbPath = join(dbDir, 'restart.db');
    const projDir = join(root, 'restart-proj-dir');
    mkdirSync(projDir, { recursive: true });
    const first = openDatabase({ path: dbPath });
    runMigrations(first, allMigrations);
    const pid = registerProject(
      first,
      { path: projDir, alias: 'restart-proj' },
      { actor: USERNAME, now: NOW },
    ).id;
    const c = createCard(
      first,
      { projectId: pid, title: 'Restarted archive' },
      { actor: USERNAME, now: NOW },
    );
    updateCard(
      first,
      c.id,
      { status: 'in_progress', expectedRevision: 1 },
      { actor: USERNAME, now: NOW },
    );
    updateCard(first, c.id, { status: 'done', expectedRevision: 2 }, { actor: USERNAME, now: NOW });
    first
      .statement(
        'INSERT INTO archived_cards(card_id,project_id,archived_at,archive_revision,rearchive_suppressed_until) VALUES(?,?,?,?,?)',
      )
      .run(c.id, pid, '2026-12-15T00:00:00.000Z', 3, '2027-01-14T00:00:00.000Z');
    first.close();
    const reopened = openDatabase({ path: dbPath });
    runMigrations(reopened, allMigrations);
    expect(
      reopened
        .statement<{ c: number }>('SELECT COUNT(*) AS c FROM archived_cards WHERE card_id=?')
        .get(c.id)?.c,
    ).toBe(1);
    expect(
      reopened.statement<{ c: number }>('SELECT COUNT(*) AS c FROM cards WHERE id=?').get(c.id)?.c,
    ).toBe(1);
    reopened.close();
    rmSync(dbDir, { recursive: true, force: true });
  });
});

describe('D6a archive settings/preview routes', () => {
  it('updates settings with revision guard and previews auto-archive', async () => {
    const server = await build(app);
    const pid = register();
    const jar = await signIn(server);
    const get = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${pid}/archive-settings`,
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(get.json().settings.autoArchiveEnabled).toBe(false);
    const stale = await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${pid}/archive-settings`,
      headers: mut(jar, 's1'),
      payload: { autoAfterDays: 30, expectedRevision: 99 },
    });
    expect(stale.statusCode).toBe(409);
    const ok = await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${pid}/archive-settings`,
      headers: mut(jar, 's2'),
      payload: { autoAfterDays: 30, expectedRevision: 1 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings.revision).toBe(2);
    const preview = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${pid}/archive-preview?days=30`,
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(preview.statusCode).toBe(200);
    const bad = await server.inject({
      method: 'GET',
      url: '/api/v1/archive/search',
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(bad.statusCode).toBe(400);
    await server.close();
  });
});

describe('D6a archive route optional branches', () => {
  it('handles preview without days, search limit and enable flag', async () => {
    const server = await build(app);
    const pid = register();
    const jar = await signIn(server);
    const hdrs = { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') };
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/projects/${pid}/archive-preview`,
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/archive/search?q=x&limit=51',
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(400);
    const ok = await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${pid}/archive-settings`,
      headers: mut(jar, 'e1'),
      payload: { autoArchiveEnabled: true, autoAfterDays: 5, expectedRevision: 1 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings.autoArchiveEnabled).toBe(true);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/archive/search?q=x&projectId=${pid}&limit=10`,
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(200);
    await server.close();
  });
});

describe('D6a archive route validation branches', () => {
  it('rejects malformed inputs and exercises auto-run', async () => {
    const server = await build(app);
    const pid = register();
    const jar = await signIn(server);
    const hdrs = { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') };
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/projects/${pid}/archive-preview?days=0`,
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/projects/${pid}/archive-preview?days=abc`,
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: `/api/v1/projects/${pid}/archive-settings`,
          headers: mut(jar, 'v1'),
          payload: { autoAfterDays: 10 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/projects/${pid}/archive-auto-run`,
          headers: mut(jar, 'v2'),
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    const id = doneCard(pid);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/cards/${id}/archive`,
          headers: mut(jar, 'v3'),
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/archive/search?q=x&limit=abc',
          headers: hdrs,
        })
      ).statusCode,
    ).toBe(400);
    await server.close();
  });
});
