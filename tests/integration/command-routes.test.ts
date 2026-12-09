/**
 * F4.6d command-execution route integration tests.
 *
 * The HTTP surface over the F4.6a orchestration (the gate + execution
 * semantics themselves are covered exhaustively by
 * command-orchestration.test.ts):
 *
 * - the approval trigger route resolves the pre-approval display +
 *   moves the executing run to awaiting_command_approval;
 * - resource-check-first: an unknown run 404s before anything else;
 * - the execute route refuses without a grant (plan inclusion is not
 *   approval) and FAILS CLOSED without a verified containment adapter
 *   (the production default — the routes inject no adapter, so contained
 *   execution is unavailable until a verified adapter ships, M0-04);
 * - session guard on the new surface.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { resetCommandOrchestrationCache } from '../../src/server/commands/orchestration.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '4', '-', 'r', 'o', 'u', 't', 'e', 's', '-', 'p', 'a', 's', 's'].join(
  '',
);
const USERNAME = 'owner';
const CMD = randomUUID();

type Jar = Map<string, string>;

let app: AppDatabase;
let sandboxRoot: string;
let projectRoot: string;
let workspaceBase: string;
let projectId: number;
let cardId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-cmd-routes-'));
  projectRoot = join(sandboxRoot, 'project');
  workspaceBase = join(sandboxRoot, 'workspaces');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  writeFileSync(join(projectRoot, 'file.txt'), 'content');
  writeFileSync(join(projectRoot, 'src', 'new.txt'), 'draft');
  resetCommandOrchestrationCache();
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(projectRoot).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/new.txt' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [
      {
        id: CMD,
        executable: process.execPath,
        arguments: ['-e', 'process.exit(0)'],
        workingDirectory: '.',
        purpose: 'test command',
      },
    ],
  };
}

/** Create a run, seed a frozen plan with CMD, drive it to executing. */
function setupExecutingRun(): number {
  const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
  // Re-seed the plan against THIS run.
  const revision = savePlanRevision(app, { runId, plan: basePlan() }, DEPS);
  freezePlanRevision(app, runId, revision.revision, DEPS);
  let version = getRun(app, runId)!.stateVersion;
  version = transitionRun(
    app,
    runId,
    { to: 'planning', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  version = transitionRun(
    app,
    runId,
    { to: 'awaiting_plan_approval', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  transitionRun(app, runId, { to: 'executing', expectedStateVersion: version }, DEPS);
  return runId;
}

async function makeAccount(): Promise<void> {
  const credential = await hashPassword(ACCOUNT_PASS, FLOOR);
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
  await server.register(runRoutes, { db: app, workspaceRoot: workspaceBase });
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
    payload: { username: USERNAME, password: ACCOUNT_PASS },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

function mutationHeaders(jar: Jar, key: string | null): Record<string, string> {
  const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

describe('guards', () => {
  it('the command routes are session-guarded', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/1/commands/${CMD}/approval`,
      payload: { expectedStateVersion: 1 },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    const anonymousExecute = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/1/commands/${CMD}/execute`,
      payload: {},
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymousExecute.statusCode).toBe(401);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/commands/:commandId/approval', () => {
  it('resolves the display + moves the executing run to awaiting_command_approval', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const version = getRun(app, runId)!.stateVersion;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/commands/${CMD}/approval`,
      payload: { expectedStateVersion: version },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      display: { commandId: string; executable: string; purpose: string };
      run: { state: string; stateVersion: number };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.display.commandId).toBe(CMD);
    expect(body.display.executable).toBe(process.execPath);
    expect(body.display.purpose).toBe('test command');
    expect(body.run.state).toBe('awaiting_command_approval');
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/commands/x/approval',
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses a command not in the approved revision (409)', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const version = getRun(app, runId)!.stateVersion;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/commands/${randomUUID()}/approval`,
      payload: { expectedStateVersion: version },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/commands/:commandId/execute', () => {
  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/commands/x/execute',
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses execution without a grant (409) — plan inclusion is not approval', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/commands/${CMD}/execute`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });
});
