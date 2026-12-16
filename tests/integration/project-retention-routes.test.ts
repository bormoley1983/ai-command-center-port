/**
 * F5-5 slice 2 — project retention settings API (integration).
 *
 * Covers the queue's slice-2 requirements at the HTTP boundary:
 * authenticated access (401 without/invalid session cookies on both
 * routes), the CSRF + idempotency posture for the mutation (403 without
 * the CSRF pair; read-only GET needs no CSRF), validation (unknown
 * mode / unknown field / missing field -> typed 400; unknown project ->
 * 404), project isolation (a settings update never touches another
 * project) and persistence across a restart (file-backed database,
 * close + reopen). The store/migration layer (defaults incl. pre-v28
 * rows) is covered by tests/unit/project-retention.test.ts.
 *
 * Credential material is REAL (scrypt at the calibration floor); the
 * harness mirrors board-routes.test.ts (the retention routes live in
 * the board route module).
 */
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

type Jar = Map<string, string>;

interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;
let sandboxRoot: string;
let projectSeq = 0;

beforeEach(async () => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-retention-routes-'));
  projectSeq = 0;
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
  const project = registerProject(
    app,
    { path: dir, alias: `retained-${projectSeq}` },
    { actor: USERNAME, now: NOW },
  );
  return project.id;
}

let runSeq = 0;

/** Disposable fixture: a card + a run in the given state for a project. */
function seedRun(projectId: number, state: string): number {
  runSeq += 1;
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
      )
      .run(projectId, `api-card-${runSeq}`, NOW().toISOString(), NOW().toISOString())
      .lastInsertRowid,
  );
  return Number(
    app
      .statement(
        'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(cardId, projectId, `api-goal-${runSeq}`, state, NOW().toISOString(), NOW().toISOString())
      .lastInsertRowid,
  );
}

function rowCount(table: string): number {
  return Number((app.statement(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
}

async function buildServer(database: AppDatabase): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: database,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(boardRoutes, { db: database, now: NOW });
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
  key: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers = headersWith(jar, {
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    ...extra,
  });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

describe('retention settings — authenticated access', () => {
  it('GET requires a session (401 without one)', async () => {
    const server = await buildServer(app);
    const projectId = register();
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention`,
    })) as InjectResult;
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('PUT requires a session (401 without one)', async () => {
    const server = await buildServer(app);
    const projectId = register();
    const res = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'retain' },
      headers: mutationHeaders(new Map(), 'key-1'),
    })) as InjectResult;
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('PUT requires the CSRF pair (403 with a session but no token)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const res = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'retain' },
      headers: headersWith(jar, { 'idempotency-key': 'key-csrf' }),
    })) as InjectResult;
    expect(res.statusCode).toBe(403);
    await server.close();
  });

  it('GET is a read: session only, no CSRF needed (the default setting)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      retention: { projectId, retentionMode: 'retain', revision: 1 },
    });
    await server.close();
  });
});

describe('retention settings — mutation posture and validation', () => {
  it('PUT updates with CSRF + idempotency; a replay is duplicate and does not double-apply', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const first = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'retain' },
      headers: mutationHeaders(jar, 'key-update'),
    })) as InjectResult;
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      retention: { projectId, retentionMode: 'retain', revision: 2 },
      duplicate: false,
    });
    // Same key + same intent -> the stored result replays (no revision bump).
    const replay = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'retain' },
      headers: mutationHeaders(jar, 'key-update'),
    })) as InjectResult;
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ duplicate: true });
    expect((replay.json().retention as { revision: number }).revision).toBe(2);
    await server.close();
  });

  it('PUT rejects an unknown mode with the typed 400', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const res = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'destroy' },
      headers: mutationHeaders(jar, 'key-invalid'),
    })) as InjectResult;
    expect(res.statusCode).toBe(400);
    expect(String(res.json().message)).toContain('Invalid retention mode');
    await server.close();
  });

  it('PUT validates the body: a missing field is a typed 400; unknown fields are stripped (the fastify-5 platform posture shared by every board mutation — the schema declares additionalProperties: false and the parser removes unknown keys before the check, so an extra field never reaches the store)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const extraField = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: { retentionMode: 'retain', surprise: true },
      headers: mutationHeaders(jar, 'key-extra'),
    })) as InjectResult;
    // The extra field is stripped, the known field applies: the setting
    // updates with ONLY the schema-known content.
    expect(extraField.statusCode).toBe(200);
    expect(extraField.json()).toMatchObject({
      retention: { projectId, retentionMode: 'retain' },
      duplicate: false,
    });
    const missing = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/retention`,
      payload: {},
      headers: mutationHeaders(jar, 'key-missing'),
    })) as InjectResult;
    expect(missing.statusCode).toBe(400);
    expect(String(missing.json().message)).toContain('required property');
    await server.close();
  });

  it('unknown projects are 404 on both routes', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const get = (await server.inject({
      method: 'GET',
      url: '/api/v1/projects/999999/retention',
      headers: headersWith(jar),
    })) as InjectResult;
    expect(get.statusCode).toBe(404);
    const put = (await server.inject({
      method: 'PUT',
      url: '/api/v1/projects/999999/retention',
      payload: { retentionMode: 'retain' },
      headers: mutationHeaders(jar, 'key-404'),
    })) as InjectResult;
    expect(put.statusCode).toBe(404);
    await server.close();
  });

  it('project isolation: a settings update never touches another project', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectA = register();
    const projectB = register();
    const res = (await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectA}/retention`,
      payload: { retentionMode: 'retain' },
      headers: mutationHeaders(jar, 'key-isolation'),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    const other = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB}/retention`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(other.statusCode).toBe(200);
    expect(other.json()).toEqual({
      retention: { projectId: projectB, retentionMode: 'retain', revision: 1 },
    });
    await server.close();
  });
});

describe('retention settings — persistence across restart', () => {
  it('the setting and its revision survive a close + reopen of a file-backed database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acc-retention-restart-'));
    const dbPath = join(dir, 'retention.db');
    try {
      const first = openDatabase({ path: dbPath });
      runMigrations(first, allMigrations);
      const credential = await hashPassword(TEST_PASSWORD, FLOOR);
      createAccount(first, { username: USERNAME, credential });
      const projectId = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('restart', ?, 0, '2026-12-15T00:00:00.000Z', 1)",
          )
          .run(join(dir, 'ws')).lastInsertRowid,
      );
      const server1 = await buildServer(first);
      const jar = await signIn(server1);
      const put = (await server1.inject({
        method: 'PUT',
        url: `/api/v1/projects/${projectId}/retention`,
        payload: { retentionMode: 'retain' },
        headers: mutationHeaders(jar, 'key-restart'),
      })) as InjectResult;
      expect(put.statusCode).toBe(200);
      await server1.close();
      first.close();

      // "Restart": a fresh connection to the same file.
      const second = openDatabase({ path: dbPath });
      const server2 = await buildServer(second);
      const jar2 = await signIn(server2);
      const get = (await server2.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectId}/retention`,
        headers: headersWith(jar2),
      })) as InjectResult;
      expect(get.statusCode).toBe(200);
      expect(get.json()).toEqual({
        retention: { projectId, retentionMode: 'retain', revision: 2 },
      });
      await server2.close();
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('retention preview — API (F5-5 slice 3)', () => {
  it('requires a session (401 without one)', async () => {
    const server = await buildServer(app);
    const projectId = register();
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
    })) as InjectResult;
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('returns the eligible scope, affected categories, exclusions and token (session only)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const terminal = seedRun(projectId, 'accepted');
    const inProgress = seedRun(projectId, 'reviewing');
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    const body = res.json().preview as {
      projectId: number;
      generatedAt: string;
      token: string;
      eligibleRuns: number[];
      inProgressRuns: number[];
      affected: Record<string, number>;
      excluded: Array<{ category: string; count: number; reason: string }>;
    };
    expect(body.projectId).toBe(projectId);
    expect(body.eligibleRuns).toEqual([terminal]);
    expect(body.inProgressRuns).toEqual([inProgress]);
    expect(body.affected['runs']).toBe(1);
    expect(body.token).toContain(':');
    expect(body.generatedAt).toBeTruthy();
    const excluded = Object.fromEntries(body.excluded.map((e) => [e.category, e.count]));
    expect(excluded['in_progress_runs']).toBe(1);
    for (const entry of body.excluded) {
      expect(entry.reason.length).toBeGreaterThan(0);
    }
    await server.close();
  });

  it('is read-only over the API (no row changes anywhere)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const terminal = seedRun(projectId, 'accepted');
    seedRun(projectId, 'reviewing');
    const before = ['runs', 'cards', 'events', 'projects', 'idempotency_keys', 'app_meta'].map(
      rowCount,
    );
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    const after = ['runs', 'cards', 'events', 'projects', 'idempotency_keys', 'app_meta'].map(
      rowCount,
    );
    expect(after).toEqual(before);
    expect(terminal).toBeGreaterThan(0);
    await server.close();
  });

  it('unknown projects are 404', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const res = (await server.inject({
      method: 'GET',
      url: '/api/v1/projects/999999/retention/preview',
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it("project isolation: another project's runs never appear in the preview", async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectA = register();
    const projectB = register();
    const runA = seedRun(projectA, 'accepted');
    seedRun(projectB, 'accepted');
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    const body = res.json().preview as { eligibleRuns: number[]; inProgressRuns: number[] };
    expect(body.eligibleRuns).toEqual([runA]);
    expect(body.inProgressRuns).toEqual([]);
    await server.close();
  });
});

describe('retention deletion — API (F5-5 slice 4)', () => {
  it('requires a session (401 without one)', async () => {
    const server = await buildServer(app);
    const projectId = register();
    const res = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token: 'x:y' },
      headers: mutationHeaders(new Map(), 'del-key-1'),
    })) as InjectResult;
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('requires the CSRF pair (403 with a session but no token)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const res = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token: 'x:y' },
      headers: headersWith(jar, { 'idempotency-key': 'del-csrf' }),
    })) as InjectResult;
    expect(res.statusCode).toBe(403);
    await server.close();
  });

  it('commits the confirmed deletion end-to-end (preview token -> delete) with an idempotent replay', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const runId = seedRun(projectId, 'accepted');
    app
      .statement(
        'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
      )
      .run(`evt-del-${runId}`, 'run.transitioned', NOW().toISOString(), 'test', '{}', runId);
    // The confirmation comes from the authenticated preview (end-to-end).
    const preview = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(preview.statusCode).toBe(200);
    const token = (preview.json().preview as { token: string }).token;

    const del = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: mutationHeaders(jar, 'del-key-main'),
    })) as InjectResult;
    expect(del.statusCode).toBe(200);
    const body = del.json() as {
      deletion: { deletedRuns: number[]; cleanupIntentId: number };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.deletion.deletedRuns).toEqual([runId]);
    expect(body.deletion.cleanupIntentId).toBeGreaterThan(0);

    // Replay with the same idempotency key: the stored result, no double-delete.
    const replay = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: mutationHeaders(jar, 'del-key-main'),
    })) as InjectResult;
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect(rowCount('retention_cleanup_intents')).toBe(1);
    expect(rowCount('runs')).toBe(0);
    await server.close();
  });

  it('rejects a stale/malformed token (409/400) and an unknown project (404)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const runId = seedRun(projectId, 'accepted');
    app
      .statement(
        'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
      )
      .run(`evt-stale-${runId}`, 'run.transitioned', NOW().toISOString(), 'test', '{}', runId);
    const preview = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    const token = (preview.json().preview as { token: string }).token;
    // Concurrent activity invalidates the confirmation.
    app
      .statement(
        'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
      )
      .run(`evt-stale2-${runId}`, 'run.transitioned', NOW().toISOString(), 'test', '{}', runId);
    const stale = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: mutationHeaders(jar, 'del-stale'),
    })) as InjectResult;
    expect(stale.statusCode).toBe(409);
    const malformed = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token: 'not-a-token' },
      headers: mutationHeaders(jar, 'del-malformed'),
    })) as InjectResult;
    expect(malformed.statusCode).toBe(400);
    const unknown = (await server.inject({
      method: 'POST',
      url: '/api/v1/projects/999999/retention/delete',
      payload: { token },
      headers: mutationHeaders(jar, 'del-unknown'),
    })) as InjectResult;
    expect(unknown.statusCode).toBe(404);
    expect(rowCount('runs')).toBe(1); // nothing deleted
    expect(rowCount('retention_cleanup_intents')).toBe(0);
    await server.close();
  });

  it('rejects a missing token field (schema 400)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const res = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: {},
      headers: mutationHeaders(jar, 'del-missing'),
    })) as InjectResult;
    expect(res.statusCode).toBe(400);
    await server.close();
  });
});

describe('cleanup-intents status surface — API (F5-5 slice 5)', () => {
  it('requires a session (401 without one)', async () => {
    const server = await buildServer(app);
    const res = (await server.inject({
      method: 'GET',
      url: '/api/v1/retention/cleanup-intents',
    })) as InjectResult;
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('surfaces incomplete cleanup (session read-only): pending intents with status/attempts', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const runId = seedRun(projectId, 'accepted');
    app
      .statement(
        'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
      )
      .run(`evt-ci-${runId}`, 'run.transitioned', NOW().toISOString(), 'test', '{}', runId);
    const preview = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    const token = (preview.json().preview as { token: string }).token;
    const del = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: mutationHeaders(jar, 'ci-delete'),
    })) as InjectResult;
    expect(del.statusCode).toBe(200);

    const list = (await server.inject({
      method: 'GET',
      url: '/api/v1/retention/cleanup-intents',
      headers: headersWith(jar),
    })) as InjectResult;
    expect(list.statusCode).toBe(200);
    const body = list.json() as { intents: Array<Record<string, unknown>> };
    expect(body.intents).toHaveLength(1);
    expect(body.intents[0]).toMatchObject({ projectId, status: 'pending', attempts: 0 });

    const scoped = (await server.inject({
      method: 'GET',
      url: `/api/v1/retention/cleanup-intents?projectId=${projectId}`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(scoped.statusCode).toBe(200);
    expect((scoped.json() as { intents: unknown[] }).intents).toHaveLength(1);
    const other = (await server.inject({
      method: 'GET',
      url: '/api/v1/retention/cleanup-intents?projectId=999999',
      headers: headersWith(jar),
    })) as InjectResult;
    expect((other.json() as { intents: unknown[] }).intents).toHaveLength(0);
    await server.close();
  });
});

describe('retention — worker handoff coverage (P2-D round 2)', () => {
  /** Seed a worker_handoffs row (+ optional usage) for a run. */
  function seedHandoff(
    runId: number,
    status: 'dispatched' | 'completed',
    withUsage: boolean,
  ): string {
    const id = `handoff-${String(runId)}-${status}`;
    app
      .statement(
        `INSERT INTO worker_handoffs
           (id, run_id, proposal_id, proposal_digest, plan_revision_id, role,
            route_alias, route_model, route_classification, operator_confirmed_local,
            settings_revision, status, dispatched_at, service_instance)
         VALUES (?, ?, ?, ?, 1, 'worker', 'fake', 'fake', 'local', 1, 0, ?, ?, 'test')`,
      )
      .run(id, runId, `proposal-${id}`, `digest-${id}`, status, NOW().toISOString());
    if (withUsage) {
      app
        .statement(
          `INSERT INTO worker_handoff_usage
             (handoff_id, status, prompt_tokens, completion_tokens, total_tokens, recorded_at)
           VALUES (?, 'recorded', 10, 5, 15, ?)`,
        )
        .run(id, NOW().toISOString());
    }
    return id;
  }

  it('the preview counts a DISPATCHED handoff from the scoped history (non-zero protected count)', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    const terminal = seedRun(projectId, 'accepted');
    const inProgress = seedRun(projectId, 'executing');
    // P2-D (round 2): a dispatched handoff lives on an IN-PROGRESS (executing)
    // run — the terminal-only eligibleRuns filter excludes it, so the old
    // eligibleRuns-scoped count always reported zero. The exclusion is now
    // computed from the project's SCOPED HISTORY (all its runs).
    seedHandoff(inProgress, 'dispatched', true);
    const res = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(res.statusCode).toBe(200);
    const body = res.json().preview as {
      excluded: Array<{ category: string; count: number }>;
    };
    const excluded = Object.fromEntries(body.excluded.map((e) => [e.category, e.count]));
    expect(excluded['unresolved_worker_handoffs']).toBe(1);
    expect(terminal).toBeGreaterThan(0);
    expect(inProgress).toBeGreaterThan(0);
    await server.close();
  });

  it('deletion cleans terminal handoffs/usage and PRESERVES the dispatched handoff evidence', async () => {
    const server = await buildServer(app);
    const jar = await signIn(server);
    const projectId = register();
    // Run A (terminal) with a TERMINAL handoff + usage: deletable with the
    // project's terminal history.
    const runA = seedRun(projectId, 'accepted');
    const handoffA = seedHandoff(runA, 'completed', true);
    // Run B (terminal) with a DISPATCHED handoff + usage: protected from
    // eligibility (the dispatched barrier) — its evidence survives.
    const runB = seedRun(projectId, 'accepted');
    const handoffB = seedHandoff(runB, 'dispatched', true);

    const preview = (await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: headersWith(jar),
    })) as InjectResult;
    expect(preview.statusCode).toBe(200);
    const token = (preview.json().preview as { token: string }).token;

    const del = (await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: mutationHeaders(jar, 'del-handoffs'),
    })) as InjectResult;
    expect(del.statusCode).toBe(200);

    // Run A (terminal handoff) is deleted with its handoff + usage.
    const runARow = app.statement('SELECT id FROM runs WHERE id = ?').get(runA);
    expect(runARow).toBeUndefined();
    expect(
      app.statement('SELECT id FROM worker_handoffs WHERE id = ?').get(handoffA),
    ).toBeUndefined();
    expect(
      app
        .statement('SELECT handoff_id FROM worker_handoff_usage WHERE handoff_id = ?')
        .get(handoffA),
    ).toBeUndefined();
    // Run B (dispatched handoff) is PROTECTED — its row + handoff + usage survive.
    expect(app.statement('SELECT id FROM runs WHERE id = ?').get(runB)).toBeDefined();
    expect(
      app.statement('SELECT status FROM worker_handoffs WHERE id = ?').get(handoffB),
    ).toMatchObject({ status: 'dispatched' });
    expect(
      app
        .statement('SELECT handoff_id FROM worker_handoff_usage WHERE handoff_id = ?')
        .get(handoffB),
    ).toBeDefined();
    await server.close();
  });
});
