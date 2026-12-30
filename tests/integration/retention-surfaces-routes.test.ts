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
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { registerProject } from '../../src/server/workspace/registration.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'horse';
const USERNAME = 'owner';
const NOW = (): Date => new Date('2026-12-15T00:00:00.000Z');
const BASE = '/api/v1/projects';

type Jar = Map<string, string>;
interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;
let sandboxRoot: string;
let projectSeq = 0;
let keySeq = 0;

beforeEach(async () => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-retention-surfaces-routes-'));
  projectSeq = 0;
  keySeq = 0;
  const credential = await hashPassword(TEST_PASSWORD, FLOOR);
  createAccount(app, { username: USERNAME, credential });
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function register(): number {
  projectSeq += 1;
  const dir = join(sandboxRoot, `proj-${projectSeq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(
    app,
    { path: dir, alias: `surfaces-${projectSeq}` },
    { actor: USERNAME, now: NOW },
  ).id;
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
  await server.register(boardRoutes, { db: app, now: NOW });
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
    payload: { username: USERNAME, password: TEST_PASSWORD },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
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

function mutationHeaders(
  jar: Jar,
  key: string | null = null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '', ...extra });
  headers['idempotency-key'] = key ?? `key-${++keySeq}`;
  return headers;
}

async function preview(
  server: FastifyInstance,
  jar: Jar,
  projectId: number,
  query = '',
): Promise<InjectResult> {
  return (await server.inject({
    method: 'GET',
    url: `${BASE}/${projectId}/retention/surfaces/preview${query}`,
    headers: headersWith(jar),
  })) as InjectResult;
}

describe('retention surfaces — preview', () => {
  it('requires a session (401) and validates project ids', async () => {
    const server = await buildServer();
    const projectId = register();
    expect(
      (
        (await server.inject({
          method: 'GET',
          url: `${BASE}/${projectId}/retention/surfaces/preview`,
        })) as InjectResult
      ).statusCode,
    ).toBe(401);
    const jar = await signIn(server);
    expect((await preview(server, jar, 9999)).statusCode).toBe(404);
    expect(
      (
        (await server.inject({
          method: 'GET',
          url: `${BASE}/abc/retention/surfaces/preview`,
          headers: headersWith(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    const ok = await preview(server, jar, projectId);
    expect(ok.statusCode).toBe(200);
    expect(typeof ok.json().preview).toBe('object');
    await server.close();
  });
});

describe('retention surfaces — hold / hold-release', () => {
  it('enforces CSRF, validates body, and releases only within the owning project', async () => {
    const server = await buildServer();
    const pid = register();
    const other = register();
    const jar = await signIn(server);
    // CSRF: session cookie but no CSRF token
    const noCsrf = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/hold`,
      payload: { surface: 'attachments' },
      headers: headersWith(jar, { 'idempotency-key': 'k1' }),
    })) as InjectResult;
    expect(noCsrf.statusCode).toBe(403);
    // Body validation
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/hold`,
          payload: { surface: '' },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/hold`,
          payload: { surface: 'bogus' },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    // Success + idempotent replay with same key
    const hold = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/hold`,
      payload: { surface: 'attachments' },
      headers: mutationHeaders(jar, 'hold-1'),
    })) as InjectResult;
    expect(hold.statusCode).toBe(200);
    const holdId = (hold.json().result as { id: number }).id;
    const replay = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/hold`,
      payload: { surface: 'attachments' },
      headers: mutationHeaders(jar, 'hold-1'),
    })) as InjectResult;
    expect(replay.json().result).toEqual(hold.json().result);
    expect((await preview(server, jar, pid)).json().preview).toMatchObject({
      held: ['attachments'],
    });
    // Cross-project release is rejected
    const cross = (await server.inject({
      method: 'POST',
      url: `${BASE}/${other}/retention/surfaces/hold-release`,
      payload: { holdId },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(cross.statusCode).toBe(404);
    expect((await preview(server, jar, pid)).json().preview).toMatchObject({
      held: ['attachments'],
    });
    // Body validation on release
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/hold-release`,
          payload: { holdId: 0 },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    // Owning project releases
    const released = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/hold-release`,
      payload: { holdId },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(released.statusCode).toBe(200);
    expect((await preview(server, jar, pid)).json().preview).toMatchObject({ held: [] });
    await server.close();
  });
});

describe('retention surfaces — remove / recover / cleanup', () => {
  it('removes via preview token, rejects stale tokens, recovers, and gates cleanup', async () => {
    const server = await buildServer();
    const pid = register();
    const jar = await signIn(server);
    const seedCard = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, 'seed-card', 'todo', ?, ?)",
        )
        .run(pid, NOW().toISOString(), NOW().toISOString()).lastInsertRowid,
    );
    app
      .statement(
        "INSERT INTO conversation_queued_messages (user, card_id, project_id, seq, body, delivery_kind, status, client_intent, created_at) VALUES ('owner', ?, ?, 1, 'seed', 'queued', 'delivered', 'seed-intent', ?)",
      )
      .run(seedCard, pid, NOW().toISOString());
    const pv = await preview(server, jar, pid);
    expect(pv.statusCode).toBe(200);
    const token = (pv.json().preview as { token: string }).token;
    // Malformed token -> 400; well-formed token for another project -> stale (409)
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/remove`,
          payload: { token: 'nope' },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    const otherToken = (
      (await preview(server, jar, register())).json().preview as { token: string }
    ).token;
    const stale = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/remove`,
      payload: { token: otherToken },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(stale.statusCode).toBe(409);
    // Body validation
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/remove`,
          payload: {},
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    // Success
    const removed = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/remove`,
      payload: { token },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(removed.statusCode).toBe(200);
    const batchId = (removed.json().result as { batchId: string }).batchId;
    // Reuse of the consumed token is rejected once the scope has changed (a hold appears)
    app
      .statement(
        'INSERT INTO retention_holds (project_id, surface, actor, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(pid, 'attachments', 'owner', NOW().toISOString());
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/remove`,
          payload: { token },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(409);
    // Recover unknown batch
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/recover`,
          payload: { batchId: 'missing' },
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(404);
    // Recover
    const recovered = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/recover`,
      payload: { batchId },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(recovered.statusCode).toBe(200);
    expect((recovered.json().result as { restored: object }).restored).toBeDefined();
    // Cleanup: invalid body, then permanent:false is a safe no-op, permanent:true succeeds
    expect(
      (
        (await server.inject({
          method: 'POST',
          url: `${BASE}/${pid}/retention/surfaces/cleanup`,
          payload: {},
          headers: mutationHeaders(jar),
        })) as InjectResult
      ).statusCode,
    ).toBe(400);
    const dry = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/cleanup`,
      payload: { permanent: false },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(dry.statusCode).toBe(200);
    expect((dry.json().result as { purged: number }).purged).toBe(0);
    const purged = (await server.inject({
      method: 'POST',
      url: `${BASE}/${pid}/retention/surfaces/cleanup`,
      payload: { permanent: true },
      headers: mutationHeaders(jar),
    })) as InjectResult;
    expect(purged.statusCode).toBe(200);
    await server.close();
  });
});
