/**
 * F4.6d command-execution route integration tests.
 *
 * The HTTP surface over the F4.6a orchestration (the gate + execution
 * semantics themselves are covered exhaustively by
 * command-orchestration.test.ts):
 *
 * - the approval trigger route resolves the pre-approval display +
 *   moves the executing run to awaiting_command_approval;
 * - the F4.6b worker trigger route (POST /runs/:id/worker/commands/
 *   approval) advances the run by requesting approval for the NEXT
 *   unresolved command — the on-demand driver for the worker loop's
 *   command step;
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
  recordCommandApproval,
  resolveCommandApproval,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import type { ResolvedCommandDisplay } from '../../src/server/commands/gate.js';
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
  // Bounded retry (repo pattern: workspace-commands.test.ts,
  // crash-recovery.test.ts): real children execute with their CWD
  // inside this sandbox; on Windows a dying child holds its CWD handle
  // briefly after exit and the plain rmSync then fails with EPERM.
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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

/** Create a run, seed a frozen plan with CMD, drive it to executing.
 *  Pass `commands` to override the plan's commands (e.g. `[]` for a
 *  command-less plan). */
function setupExecutingRun(commands?: PlanRevisionInput['commands']): number {
  const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
  // Re-seed the plan against THIS run.
  const plan: PlanRevisionInput = commands === undefined ? basePlan() : { ...basePlan(), commands };
  const revision = savePlanRevision(app, { runId, plan }, DEPS);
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

/**
 * A minimal well-formed resolved display. recordCommandApproval persists
 * it, and the post-grant Execute read rides it along to the UI — but the
 * read's filtering never inspects its CONTENT, so the values are
 * placeholders (the gate resolves the real display at execute time).
 */
function displayFor(commandId: string): ResolvedCommandDisplay {
  return {
    commandId,
    executable: process.execPath,
    plannedExecutable: process.execPath,
    arguments: [],
    workingDirectory: '.',
    plannedWorkingDirectory: '.',
    purpose: null,
    containment: 'contained',
    accessEffects: [],
    containmentStatus: { mode: 'contained', available: false, reason: 'test', capabilities: [] },
  };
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
    const anonymousWorker = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/commands/approval',
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymousWorker.statusCode).toBe(401);
    const anonymousProposal = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      payload: { analysisResult: { x: 1 } },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymousProposal.statusCode).toBe(401);
    const anonymousReview = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/review',
      payload: { reviewerModel: 'r', outcome: 'approved', findings: [], observedCheckIds: [] },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymousReview.statusCode).toBe(401);
    const anonymousAcceptance = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/acceptance',
      payload: { proposalDigest: 'any' },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymousAcceptance.statusCode).toBe(401);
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

describe('POST /api/v1/runs/:id/worker/commands/approval (F4.6b worker trigger)', () => {
  it('requests approval for the next unresolved command + moves the run to awaiting_command_approval', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/commands/approval`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      requested: boolean;
      commandId?: string;
      approval?: { display: { commandId: string }; run: { state: string } };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.requested).toBe(true);
    expect(body.commandId).toBe(CMD);
    expect(body.approval?.display.commandId).toBe(CMD);
    expect(body.approval?.run.state).toBe('awaiting_command_approval');
    // The run actually moved + the pending display is the UI's source.
    expect(getRun(app, runId)!.state).toBe('awaiting_command_approval');
    await server.close();
  });

  it('requests nothing (run stays executing) when the plan carries no commands', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/commands/approval`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { requested: boolean; duplicate: boolean };
    expect(body.requested).toBe(false);
    expect(body.duplicate).toBe(false);
    expect(getRun(app, runId)!.state).toBe('executing');
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/worker/commands/approval',
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses a run that is not executing (400)', async () => {
    await makeAccount();
    // A fresh run is in draft — the worker command step needs executing.
    const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/commands/approval`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('a retry with the same idempotency key returns the original result (duplicate)', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/commands/approval`,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // The run is now awaiting; a retry with the SAME key must return the
    // original result (duplicate), never re-run the step against the moved
    // run.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/commands/approval`,
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { requested: boolean; commandId?: string; duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect(body.commandId).toBe(CMD);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/worker/proposal (F4.6b worker proposal step)', () => {
  it('assembles the proposal + moves the executing run to reviewing', async () => {
    await makeAccount();
    // Command-less plan: the proposal step is what this tests; the
    // command-completion gate (finding #2) has its own route tests below.
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'analysis only', findings: [] } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      proposal: { status: string; runId: number };
      run: { state: string };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.proposal.status).toBe('proposed');
    expect(body.proposal.runId).toBe(runId);
    expect(body.run.state).toBe('reviewing');
    // The run actually moved (the "worker finished" edge).
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('refuses an analysis-only run with no analysisResult (empty patch, 400) + leaves the run executing', async () => {
    await makeAccount();
    // Command-less plan so the 400 is for the RIGHT reason (the missing
    // analysisResult), not the command-completion gate (finding #2).
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    // Atomic: the refusal rolled back — the run never moved to reviewing.
    expect(getRun(app, runId)!.state).toBe('executing');
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/worker/proposal',
      payload: { analysisResult: { x: 1 } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses a run that is not executing (400)', async () => {
    await makeAccount();
    // A fresh run is in draft — the proposal step needs executing.
    const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { x: 1 } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('a retry with the same idempotency key returns the original result (duplicate)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();
    const payload = { analysisResult: { summary: 'analysis only' } };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // The run is now reviewing; a retry with the SAME key must return the
    // original result (duplicate), never re-run the step against the moved
    // run.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as {
      proposal: { status: string };
      run: { state: string };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(true);
    expect(body.run.state).toBe('reviewing');
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/review (F4.6b worker review step)', () => {
  /** Drive an executing run to `reviewing` via the proposal route. */
  async function toReviewing(server: FastifyInstance, jar: Jar, runId: number): Promise<void> {
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
  }

  it('approved records the review + moves the run to awaiting_acceptance', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      review: { outcome: string };
      run: { state: string };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.review.outcome).toBe('approved');
    expect(body.run.state).toBe('awaiting_acceptance');
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    await server.close();
  });

  it('changes_requested sends the run back to executing (fix cycle)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'changes_requested',
        findings: [{ severity: 'warning', message: 'naming' }],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { run: { state: string } };
    expect(body.run.state).toBe('executing');
    await server.close();
  });

  it('rejected pauses the run (resume -> plan revision) instead of refusing', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'rejected',
        findings: [],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      review: { outcome: string };
      run: { state: string; resumeState: string | null };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.review.outcome).toBe('rejected');
    // The fail-closed pause: the run moves to paused on the EXISTING
    // reviewing -> paused edge with the recorded resume target (the resume
    // route transitions there); no new terminal lifecycle edge is guessed.
    expect(body.run.state).toBe('paused');
    expect(body.run.resumeState).toBe('awaiting_plan_approval');
    expect(getRun(app, runId)!.state).toBe('paused');
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/review',
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses a run that is not reviewing (400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun(); // executing, not reviewing
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('a retry with the same idempotency key returns the original result (duplicate)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const key = randomUUID();
    const payload = {
      reviewerModel: 'reviewer',
      outcome: 'approved',
      findings: [],
      observedCheckIds: [],
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // The run is now awaiting_acceptance; a retry with the SAME key must
    // return the original result (duplicate), never re-run the step.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { run: { state: string }; duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect(body.run.state).toBe('awaiting_acceptance');
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/acceptance (F4.6b worker acceptance step)', () => {
  /** Drive an executing run to `awaiting_acceptance` (proposal + review approved); return the proposal digest. */
  async function toAccepting(server: FastifyInstance, jar: Jar, runId: number): Promise<string> {
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const reviewRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {
        reviewerModel: 'reviewer',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(reviewRes.statusCode).toBe(200);
    const reviewBody = reviewRes.json() as {
      proposal: { proposalDigest: string };
      run: { state: string };
    };
    expect(reviewBody.run.state).toBe('awaiting_acceptance');
    return reviewBody.proposal.proposalDigest;
  }

  it('analysis-only acceptance moves the run to accepted', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const digest = await toAccepting(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload: { proposalDigest: digest },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      run: { state: string };
      proposal: { proposalDigest: string };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.run.state).toBe('accepted');
    expect(body.proposal.proposalDigest).toBe(digest);
    expect(getRun(app, runId)!.state).toBe('accepted');
    await server.close();
  });

  it('refuses a stale/mismatched proposal digest (409)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toAccepting(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload: { proposalDigest: 'stale-digest' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/acceptance',
      payload: { proposalDigest: 'any' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('refuses a run that is not awaiting_acceptance (400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun(); // executing, not awaiting_acceptance
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload: { proposalDigest: 'any' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('a retry with the same idempotency key returns the original result (duplicate)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const digest = await toAccepting(server, jar, runId);
    const key = randomUUID();
    const payload = { proposalDigest: digest };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // The run is now accepted; a retry with the SAME key must return the
    // original result (duplicate), never re-run the step.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { run: { state: string }; duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect(body.run.state).toBe('accepted');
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

  it('the unrestricted opt-in + risk acknowledgment still require a fresh grant (409 without one)', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    // The route forwards the unrestricted opt-in + the persisted risk
    // acknowledgment to the orchestration, but the gate STILL requires a
    // fresh explicit grant before any launch — without one the request is
    // refused (409), never executed. (Opt-in is not approval.)
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/commands/${CMD}/execute`,
      payload: {
        unrestricted: true,
        riskAcknowledgment: 'I understand unrestricted execution has no workspace containment',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });
});

describe('GET /api/v1/runs/:id — pending command display (F4.7a Gap 2)', () => {
  it('exposes the pending command while the run awaits command approval', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const version = getRun(app, runId)!.stateVersion;
    // Request approval: records the pending display + transitions the run.
    const approval = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/commands/${CMD}/approval`,
      payload: { expectedStateVersion: version },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(approval.statusCode).toBe(200);
    // The run detail now carries the pending command (the UI's display
    // source — no extra call, no re-trigger risk).
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      run: { state: string };
      pendingCommand?: {
        commandId: string;
        status: string;
        display: { commandId: string; executable: string };
      };
    };
    expect(body.run.state).toBe('awaiting_command_approval');
    expect(body.pendingCommand).toBeDefined();
    expect(body.pendingCommand!.commandId).toBe(CMD);
    expect(body.pendingCommand!.status).toBe('pending');
    expect(body.pendingCommand!.display.commandId).toBe(CMD);
    expect(body.pendingCommand!.display.executable).toBe(process.execPath);
    await server.close();
  });

  it('omits the pending command when the run is not awaiting command approval', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as { run: { state: string }; pendingCommand?: unknown };
    expect(body.run.state).toBe('executing');
    expect(body.pendingCommand).toBeUndefined();
    await server.close();
  });
});

describe('GET /api/v1/runs/:id — granted pending-execution commands (F4 post-grant Execute surface)', () => {
  it('exposes granted-but-unclaimed commands while the run is executing', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    // Grant CMD at the data layer — the decision path leaves the approval
    // `granted` and the run `executing`; no claim exists yet, so the
    // command is granted-but-not-executed (Execute-able).
    recordCommandApproval(app, { runId, commandId: CMD, display: displayFor(CMD) }, DEPS);
    resolveCommandApproval(app, runId, 'granted', DEPS);
    const server = await buildServer();
    const jar = await signIn(server);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      run: { state: string };
      pendingExecution?: Array<{
        commandId: string;
        status: string;
        display: { commandId: string };
      }>;
    };
    expect(body.run.state).toBe('executing');
    expect(body.pendingExecution).toBeDefined();
    expect(body.pendingExecution!.map((approval) => approval.commandId)).toEqual([CMD]);
    expect(body.pendingExecution![0]!.status).toBe('granted');
    expect(body.pendingExecution![0]!.display.commandId).toBe(CMD);
    await server.close();
  });

  it('omits pendingExecution when the run is not executing', async () => {
    await makeAccount();
    // A fresh run is in draft (not executing) — the field is state-gated,
    // mirroring pendingCommand's awaiting_command_approval gate.
    const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
    const server = await buildServer();
    const jar = await signIn(server);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as { run: { state: string }; pendingExecution?: unknown };
    expect(body.run.state).toBe('draft');
    expect(body.pendingExecution).toBeUndefined();
    await server.close();
  });
});

describe('GET /api/v1/runs/:id/proposals (F4 read side — the worker ledger)', () => {
  /** Assemble a proposal for an executing run via the worker route; return its id. */
  async function assembleViaWorker(
    server: FastifyInstance,
    jar: Jar,
    runId: number,
  ): Promise<string> {
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { proposal: { id: string } };
    return body.proposal.id;
  }

  it('lists an empty proposal list for a run with no proposals', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { proposals: unknown[] };
    expect(body.proposals).toEqual([]);
    await server.close();
  });

  it('lists the run assembled proposal', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalId = await assembleViaWorker(server, jar, runId);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { proposals: Array<{ id: string; runId: number; status: string }> };
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0]!.id).toBe(proposalId);
    expect(body.proposals[0]!.runId).toBe(runId);
    expect(body.proposals[0]!.status).toBe('proposed');
    await server.close();
  });

  it('returns the proposal aggregate (operations + reviews + checks)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalId = await assembleViaWorker(server, jar, runId);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals/${proposalId}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      proposal: { id: string; runId: number; status: string; proposalDigest: string };
      operations: unknown[];
      reviews: unknown[];
      checks: unknown[];
    };
    expect(body.proposal.id).toBe(proposalId);
    expect(body.proposal.runId).toBe(runId);
    // Analysis-only assembly: no file-operation intents were recorded, so
    // the ordered operation list is empty (the analysis result carries the
    // outcome); no reviews/checks recorded yet.
    expect(body.operations).toEqual([]);
    expect(body.reviews).toEqual([]);
    expect(body.checks).toEqual([]);
    await server.close();
  });

  it('404s an unknown run (resource check first) on both routes', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const list = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/proposals',
      headers: headersWith(jar),
    });
    expect(list.statusCode).toBe(404);
    const detail = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/proposals/any-id',
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(404);
    await server.close();
  });

  it('404s an unknown proposal', async () => {
    await makeAccount();
    const runId = setupExecutingRun();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals/${randomUUID()}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('404s a proposal belonging to a different run (ownership — no existence leakage)', async () => {
    await makeAccount();
    const runA = setupExecutingRun([]);
    const runB = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalId = await assembleViaWorker(server, jar, runA);
    // The proposal belongs to runA; fetching it under runB must 404 —
    // the route never leaks another run's proposal existence.
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runB)}/proposals/${proposalId}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('the proposal reads are session-guarded', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymousList = await server.inject({ method: 'GET', url: '/api/v1/runs/1/proposals' });
    expect(anonymousList.statusCode).toBe(401);
    const anonymousDetail = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/proposals/x',
    });
    expect(anonymousDetail.statusCode).toBe(401);
    await server.close();
  });
});
