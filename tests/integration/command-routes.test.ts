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
import { appendEvent } from '../../src/server/board/events.js';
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
import {
  resetCommandOrchestrationCache,
  submitRunProposal,
} from '../../src/server/commands/orchestration.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { loadProviderSettings, saveProviderSettings } from '../../src/server/provider/settings.js';
import {
  getPendingRetrySchedule,
  getRetrySchedule,
  scheduleRetry,
} from '../../src/server/review/retry-schedule.js';
import { processDueRetries } from '../../src/server/review/retry-dispatch.js';
import { getOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import {
  getProposal,
  listProposals,
  transitionProposal,
} from '../../src/server/proposals/store.js';
import {
  cancelReviewerInvocation,
  claimReviewerInvocation,
  completeReviewerInvocation,
  getActiveReviewerInvocation,
  listReviewerInvocations,
  markUncertainReviewerInvocation,
  recordVerifiedReview,
  requestReviewerCancellation,
} from '../../src/server/review/invocations.js';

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
const liveFakes: LitellmFake[] = [];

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

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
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

async function buildServer(
  opts: { providerDeps?: { fetchImpl?: typeof fetch }; now?: () => Date } = {},
): Promise<FastifyInstance> {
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
  await server.register(runRoutes, {
    db: app,
    workspaceRoot: workspaceBase,
    ...(opts.providerDeps === undefined ? {} : { providerDeps: opts.providerDeps }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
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

describe('POST /api/v1/runs/:id/review (F5-1 verified review dispatch)', () => {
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

  /** Configure the provider against a loopback fake answering with the given response text. */
  async function useFakeReviewer(
    responseText: string,
    options: { missingCapabilities?: boolean; latencyMs?: number } = {},
  ): Promise<LitellmFake> {
    const fake = await startLitellmFake({ responseText, ...options });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    return fake;
  }

  function approvedReviewerResponse(): string {
    return JSON.stringify({
      schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
      outcome: 'approved',
      findings: [],
      observedCheckIds: [],
    });
  }

  it('refuses the F4 caller-supplied review form (400) — an unverified review is no longer a valid path', async () => {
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
    expect(res.statusCode).toBe(400);
    // The run never moved: a caller-forged review cannot advance it
    // (ADR 0007; backlog P4).
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('dispatches a service-owned verified review (approved -> awaiting_acceptance, linked review)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      applied: boolean;
      invocation: { id: string; routeAlias: string };
      run: { state: string };
      reviewId: number;
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.invocation.routeAlias).toBe('fake-local');
    expect(body.run.state).toBe('awaiting_acceptance');
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    // The recorded review is LINKED (verified) — additive field (G4).
    const proposals = listProposals(app, { runId });
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals/${proposals[0]!.id}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as {
      reviews: Array<{ verified: boolean; verifiedInvocationId: string | null }>;
    };
    expect(detailBody.reviews).toHaveLength(1);
    expect(detailBody.reviews[0]!.verified).toBe(true);
    expect(detailBody.reviews[0]!.verifiedInvocationId).toBe(body.invocation.id);
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/review',
      payload: {},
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
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('refuses dispatch when the provider is not configured (409, no invocation record)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    expect(listReviewerInvocations(app, { runId }).length).toBe(0);
    await server.close();
  });

  it('records a capability denial when the role gate is not permitted (fail closed; the run stays reviewing)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse(), { missingCapabilities: true });
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      applied: boolean;
      invocation: { status: string; failureCode: string };
    };
    expect(body.applied).toBe(false);
    expect(body.status).toBe('failed');
    expect(body.invocation.status).toBe('failed');
    expect(body.invocation.failureCode).toBe('capability_denied');
    // The run stays usable: no state change, no review recorded.
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('a retry with the same idempotency key returns the original result (duplicate)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // The run is now awaiting_acceptance; a retry with the SAME key must
    // return the original result (duplicate), never re-dispatch.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { run: { state: string }; duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect(body.run.state).toBe('awaiting_acceptance');
    expect(listReviewerInvocations(app, { runId }).length).toBe(1);
    await server.close();
  });

  it('the run detail exposes the barrier-holding reviewer invocation and omits it when there is none (additive, G4; round 5: state-independent)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    // No barrier-holding invocation: the additive field is absent (executing).
    const before = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(before.statusCode).toBe(200);
    expect((before.json() as { reviewerInvocation?: unknown }).reviewerInvocation).toBeUndefined();
    // Reviewing, no active invocation: still absent.
    await toReviewing(server, jar, runId);
    const during = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(during.statusCode).toBe(200);
    expect((during.json() as { reviewerInvocation?: unknown }).reviewerInvocation).toBeUndefined();
    // Reviewing with an active invocation (pre-claimed at the data layer):
    // the additive field surfaces it. (Round 5: the exposure is no longer
    // state-gated — a holder is visible in ANY run state; the round-5 tests
    // below cover the non-reviewing states.)
    const proposal = getProposal(app, listProposals(app, { runId })[0]!.id);
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    const active = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(active.statusCode).toBe(200);
    const activeBody = active.json() as { reviewerInvocation?: { status: string } };
    expect(activeBody.reviewerInvocation?.status).toBe('dispatched');
    await server.close();
  });

  it('refuses a non-object review body (array payload -> 400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: [],
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('the dispatch route is session-guarded and CSRF-gated', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/review',
      payload: {},
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    const jar = await signIn(server);
    // A signed-in caller WITHOUT the double-submit CSRF header is refused.
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/review',
      payload: {},
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(noCsrf.statusCode).toBe(403);
    await server.close();
  });

  it('chains the persisted retry window on a retryable dispatch failure (F5-3 slice 3 route integration)', async () => {
    // The dispatch-failure integration (F5-3 slice 3): the review route's
    // INITIAL dispatch failure chains the persisted retry window (ADR 0008)
    // — the schedule is durable + restart-safe; the production tick that
    // CONSUMES it is slice 4.
    await makeAccount();
    const runId = setupExecutingRun([]);
    // The endpoint is UNREACHABLE: the probe's reachability fails with a
    // TRANSIENT disposition -> the retryable probe_error outage (the most
    // common initial dispatch failure — no fake needed).
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    const server = await buildServer();
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const key = randomUUID();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; failureCode?: string; duplicate: boolean };
    expect(body.status).toBe('failed');
    expect(body.failureCode).toBe('probe_error');
    expect(body.duplicate).toBe(false);
    // The retry window STARTED: attempt 2 is persisted, bound to the failed
    // invocation; the run stays reviewing (the outage continues on the
    // schedule).
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.failureCode).toBe('probe_error');
    expect(getRun(app, runId)!.state).toBe('reviewing');

    // A duplicate request (same idempotency key) replays the stored result
    // and does NOT re-chain (exactly one pending schedule).
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(pending?.id);
    await server.close();
  });

  it('the review route applies the STORED operator retry timing to the first persisted deadline (finding 3 production entry)', async () => {
    // Slice-3 review round-1 finding 4: the changed-timing regression in
    // retry-dispatch.test.ts calls the scheduling helper DIRECTLY and the
    // settings HTTP regression only verifies STORAGE — neither would detect
    // a review-route regression that bypasses the stored timing. This is
    // the production review-route path: store changed timing -> drive a
    // retryable review outage through POST /api/v1/runs/:id/review -> the
    // FIRST persisted deadline reflects the CONFIGURED delay (1s), not the
    // shipped default (5s). The lifecycle restart regression (the scheduler
    // chaining at the stored timing after a file-DB close/reopen) is kept
    // in retry-scheduler.test.ts.
    await makeAccount();
    const runId = setupExecutingRun([]);
    // The CHANGED operator timing: [1, 2]s retries + 3s fallback — the
    // shipped defaults [5, 15, 30]s + 60s are unmistakably distinct. The
    // endpoint is UNREACHABLE: the probe fails with the retryable
    // probe_error outage (no fake needed — the established pattern).
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
        retryConfig: { retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 3 },
      },
      0,
      DEPS,
    );
    // The FIXED clock makes the window start (the failed invocation's
    // recorded terminal time) deterministic.
    const server = await buildServer({ now: DEPS.now });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; failureCode?: string; duplicate: boolean };
    expect(body.status).toBe('failed');
    expect(body.failureCode).toBe('probe_error');
    // The FIRST persisted deadline: window start (the fixed clock) + the
    // CONFIGURED first delay (1s) — never the default 5s.
    const windowStart = DEPS.now().getTime();
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.windowStartAt).toBe(windowStart);
    expect(pending!.nextAttemptAt).toBe(windowStart + 1000);
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('completes the MISSING retry-window chain from the recorded outcome on a same-key replay — no second provider call (F5-3 slice-3 review F3)', async () => {
    // The ledger-replay guarantee: an initial dispatch that observes a
    // fully-transmitted TRANSIENT 503 commits the failed invocation; the
    // chaining write then FAILS (injected below). The idempotency key must
    // keep the committed outcome (never release it), and the same-key
    // replay must complete the missing schedule from the RECORDED outcome
    // — WITHOUT calling the provider again.
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    // The role call observes a fully-transmitted transient 503 (the probe
    // passes against the fake) -> the retryable provider_transient outage.
    // The counter proves how many proposal-bearing calls were made.
    let roleCalls = 0;
    const transient503 = async (): Promise<Response> => {
      roleCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    const server = await buildServer({ providerDeps: { fetchImpl: transient503 } });

    // Inject the chaining-write failure: a SQLite trigger aborting the
    // schedule INSERT (the chain write is ONE transaction: INSERT + event).
    app.db.exec(
      `CREATE TRIGGER injected_chain_write_failure BEFORE INSERT ON reviewer_retry_schedule
       BEGIN SELECT RAISE(ABORT, 'injected schedule write failure'); END`,
    );

    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    // The chaining failure propagates (the response is an error) — but the
    // dispatch outcome is COMMITTED and the key HOLDS it (not released).
    expect(first.statusCode).toBe(500);
    expect(roleCalls).toBe(1);
    const invocations = listReviewerInvocations(app, { runId });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.status).toBe('failed');
    expect(invocations[0]!.failureCode).toBe('provider_transient');
    // The chain write failed: no schedule exists yet.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();

    // Remove the injection; the SAME-key POST replays the stored outcome
    // and completes the missing schedule — WITHOUT another provider call.
    app.db.exec('DROP TRIGGER injected_chain_write_failure');
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { status: string; failureCode?: string; duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect(body.status).toBe('failed');
    expect(body.failureCode).toBe('provider_transient');
    // ONE proposal-bearing call, ONE initial invocation, ONE schedule
    // bound to it — the replay never re-transmitted the review.
    expect(roleCalls).toBe(1);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(1);
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.failedInvocationId).toBe(invocations[0]!.id);
    expect(pending!.failureCode).toBe('provider_transient');
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('recovers the recorded outcome after a ledger result-update failure + stale-claim reap — no second proposal-bearing send (F5-3 slice-3 review round 2 G2)', async () => {
    // The EARLIER F3 boundary: the key acquires the dispatch outcome only
    // AFTER the invocation failure commits. Inject a failure on the
    // LEDGER RESULT UPDATE (phase 3) after a fully observed 503, advance
    // the ledger clock past the staleness window, and replay the same
    // key: the dispatch bridge (recorded atomically with the claim)
    // recovers the exact key -> invocation association — the ledger +
    // the outage chain finish from the recorded outcome WITHOUT
    // retransmission.
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    let roleCalls = 0;
    const transient503 = async (): Promise<Response> => {
      roleCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    // The ledger clock is injectable through the route opts (the
    // staleness reaping reads deps.now).
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({
      providerDeps: { fetchImpl: transient503 },
      now: () => ledgerNow,
    });

    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // Inject the ledger result-update failure (phase 3): a trigger
    // aborting the idempotency_keys UPDATE. Created AFTER the setup calls
    // (their own ledger finalization must not hit it).
    app.db.exec(
      `CREATE TRIGGER injected_ledger_result_failure BEFORE UPDATE ON idempotency_keys
       BEGIN SELECT RAISE(ABORT, 'injected ledger result update failure'); END`,
    );

    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    // The dispatch COMMITTED (observed 503 -> failed invocation); the
    // ledger's result update failed -> the response is an error and the
    // key keeps its PENDING sentinel (no outcome stored).
    expect(first.statusCode).toBe(500);
    expect(roleCalls).toBe(1);
    const invocations = listReviewerInvocations(app, { runId });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.status).toBe('failed');
    expect(invocations[0]!.failureCode).toBe('provider_transient');

    // Remove the injection; advance the ledger clock PAST the staleness
    // window so the reap path applies.
    app.db.exec('DROP TRIGGER injected_ledger_result_failure');
    ledgerNow = new Date(ledgerNow.getTime() + 130_000); // > STALE_CLAIM_MS

    // The same-key replay: the stale pending claim is reaped; the re-apply
    // recovers the recorded outcome from the bridge — NO re-dispatch.
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as {
      status: string;
      failureCode?: string;
      invocation?: { id: string };
    };
    expect(body.status).toBe('failed');
    expect(body.failureCode).toBe('provider_transient');
    // ONE proposal-bearing call, ONE initial invocation ...
    expect(roleCalls).toBe(1);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(1);
    // ... and ONE schedule anchored at its recorded terminalAt (the
    // recovery-completed chain never stretches the window to the replay).
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.phase).toBe('retry');
    expect(pending!.attemptNumber).toBe(2);
    expect(pending!.failedInvocationId).toBe(invocations[0]!.id);
    const terminalMs = Date.parse(invocations[0]!.terminalAt!);
    expect(pending!.windowStartAt).toBe(terminalMs);
    expect(pending!.nextAttemptAt).toBe(terminalMs + 5_000);
    await server.close();
  });

  it('never restarts an already-handled outage on a same-key replay after the last scheduled row goes terminal (F5-3 slice-3 review round 2 G1)', async () => {
    // The stage-2 completion is tracked durably by the initial invocation:
    // a same-key replay after the chain's row went terminal (while the run
    // stays reviewing) must return the stored result — no new schedule,
    // no outage transition.
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    // The role call observes the injected failure (the probes pass against
    // the fake — providerDeps carries the ROLE call only).
    let mode: '503' | '401' = '503';
    let roleCalls = 0;
    const injected: typeof fetch = async () => {
      roleCalls += 1;
      return mode === '503'
        ? new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 })
        : new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
    };
    const server = await buildServer({ providerDeps: { fetchImpl: injected } });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { status: string; failureCode?: string };
    expect(firstBody.status).toBe('failed');
    expect(firstBody.failureCode).toBe('provider_transient');
    // The chain started: attempt 2 is pending.
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();

    // The owning chain ENDS WITHOUT pausing: the due retry observes a
    // PERMANENT 401 (provider_error) — a retry-phase terminal failure
    // settles the row `expired` and the run stays reviewing (D3).
    mode = '401';
    await processDueRetries(app, Date.now() + 10_000, {
      actor: 'owner',
      providerDeps: { fetchImpl: injected },
    });
    expect(getRetrySchedule(app, pending!.id)?.status).toBe('expired');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeUndefined();

    // The same-key replay: the stored outcome replays; stage 2 must NOT
    // restart the outage (the chain record exists — 'scheduled').
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { status: string; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.status).toBe('failed');
    // No new schedule, no outage transition, no re-transmission.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeUndefined();
    // The provider was called exactly twice (the initial dispatch + the
    // due retry) — the replay re-dispatched nothing.
    expect(roleCalls).toBe(2);
    await server.close();
  });

  it('never revives a previously SUPPRESSED outcome after the owning chain ends (F5-3 slice-3 review round 2 G1)', async () => {
    // Dispatch #2's stage 2 was suppressed (another chain owned the run);
    // its supersession is recorded durably, so the same-key replay after
    // the owning chain has ended never restarts the outage.
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    let mode: '503' | '401' = '503';
    const injected: typeof fetch = async () =>
      mode === '503'
        ? new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 })
        : new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
    const server = await buildServer({ providerDeps: { fetchImpl: injected } });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // Dispatch #1 (key A): the outage chains — attempt 2 pending (the
    // OWNING chain).
    const keyA = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, keyA),
    });
    expect(first.statusCode).toBe(200);
    const owning = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(owning).toBeDefined();

    // Dispatch #2 (key B — a different key): the run is still reviewing;
    // the new dispatch fails retryably too — its stage 2 is SUPPRESSED
    // (the pending schedule keeps ownership; the supersession is
    // recorded). Still exactly one pending schedule.
    const keyB = randomUUID();
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, keyB),
    });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { status: string }).status).toBe('failed');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')?.id).toBe(owning!.id);

    // The owning chain ENDS WITHOUT pausing: the due retry observes a
    // permanent 401 -> the row expires; the run stays reviewing (D3).
    mode = '401';
    await processDueRetries(app, Date.now() + 10_000, {
      actor: 'owner',
      providerDeps: { fetchImpl: injected },
    });
    expect(getRetrySchedule(app, owning!.id)?.status).toBe('expired');
    expect(getRun(app, runId)?.state).toBe('reviewing');

    // The SAME-key replay of dispatch #2: the suppressed outcome must
    // NEVER revive after the owning chain has ended.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, keyB),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { status: string; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    // No new schedule, no outage transition.
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(getOpenFlowIssue(app, runId, 'reviewer_outage')).toBeUndefined();
    await server.close();
  });

  it('conflicts a CHANGED localOnly intent over a released ledger row with a surviving bridge — no old outcome, no scheduled work (F5-3 slice-3 review round 3 H1)', async () => {
    // The released-claim attack: the ledger row is released/reaped while
    // the bridge SURVIVES — a fresh same-key request with a CHANGED
    // localOnly must CONFLICT (the original local-only constraint is
    // never replaced by the new request's policy, which could later send
    // the proposal to a configured cloud fallback).
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    let roleCalls = 0;
    const transient503 = async (): Promise<Response> => {
      roleCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({
      providerDeps: { fetchImpl: transient503 },
      now: () => ledgerNow,
    });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // The ORIGINAL operation: localOnly TRUE. The receipt write fails
    // (injected below) -> apply throws -> the ledger RELEASES the claim
    // while the bridge (claim-atomic) SURVIVES with the original intent.
    app.db.exec(
      `CREATE TRIGGER injected_receipt_write_failure BEFORE UPDATE ON reviewer_dispatch_bridge
       BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`,
    );
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: { localOnly: true },
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(500);
    expect(roleCalls).toBe(1);

    // Remove the injection: the ledger row is GONE (released) while the
    // bridge survives — a fresh claim is the only path left.
    app.db.exec('DROP TRIGGER injected_receipt_write_failure');

    // The CHANGED-intent request (localOnly FALSE) with the same key:
    // the bridge conflict refuses BEFORE any old outcome data is
    // returned or work scheduled.
    const changed = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: { localOnly: false },
      headers: mutationHeaders(jar, key),
    });
    expect(changed.statusCode).toBe(409);
    // No re-transmission, no scheduled work under the changed policy.
    expect(roleCalls).toBe(1);
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('reviewing');
    await server.close();
  });

  it('refuses a key freshly claimed for ANOTHER run from retrieving the earlier invocation (F5-3 slice-3 review round 3 H1)', async () => {
    await makeAccount();
    const runA = setupExecutingRun([]);
    const runB = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    let roleCalls = 0;
    const transient503 = async (): Promise<Response> => {
      roleCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({
      providerDeps: { fetchImpl: transient503 },
      now: () => ledgerNow,
    });
    const jar = await signIn(server);
    await toReviewing(server, jar, runA);
    await toReviewing(server, jar, runB);

    // Run A's original operation fails retryably; the receipt write
    // fails -> apply throws -> the ledger RELEASES the claim while the
    // bridge SURVIVES (bound to run A).
    app.db.exec(
      `CREATE TRIGGER injected_receipt_write_failure BEFORE UPDATE ON reviewer_dispatch_bridge
       BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`,
    );
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runA)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(500);
    expect(roleCalls).toBe(1);
    app.db.exec('DROP TRIGGER injected_receipt_write_failure');

    // The same key freshly claimed for RUN B (the ledger row is gone —
    // a fresh claim): the bridge's run identity refuses the retrieval
    // (the earlier run's invocation is never returned for another run's
    // claim).
    const crossRun = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runB)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(crossRun.statusCode).toBe(409);
    // Run B: no invocation, no schedule; run A's records untouched.
    expect(listReviewerInvocations(app, { runId: runB })).toHaveLength(0);
    expect(getPendingRetrySchedule(app, runB, 'reviewer')).toBeUndefined();
    expect(listReviewerInvocations(app, { runId: runA })).toHaveLength(1);
    expect(roleCalls).toBe(1);
    await server.close();
  });

  it('a valid same-intent replay recovers the ORIGINAL operation and the chain binds the original localOnly (F5-3 slice-3 review round 3 H1)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    await useFakeReviewer(approvedReviewerResponse());
    let roleCalls = 0;
    const transient503 = async (): Promise<Response> => {
      roleCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({
      providerDeps: { fetchImpl: transient503 },
      now: () => ledgerNow,
    });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // The receipt write fails -> apply throws -> the ledger RELEASES
    // the claim while the bridge SURVIVES (no receipt — the crash-edge
    // fallback reconstructs from the committed invocation).
    app.db.exec(
      `CREATE TRIGGER injected_receipt_write_failure BEFORE UPDATE ON reviewer_dispatch_bridge
       BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`,
    );
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: { localOnly: true },
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(500);
    expect(roleCalls).toBe(1);
    app.db.exec('DROP TRIGGER injected_receipt_write_failure');

    // The VALID same-intent replay (a fresh claim — the ledger row is
    // gone): the recovery returns the ORIGINAL outcome (marked as a
    // replay — H2); the chain completes from the recorded outcome, bound
    // to the ORIGINAL local-only constraint.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: { localOnly: true },
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const body = replay.json() as { status: string; failureCode?: string; duplicate: boolean };
    expect(body.status).toBe('failed');
    expect(body.failureCode).toBe('provider_transient');
    expect(body.duplicate).toBe(true);
    const pending = getPendingRetrySchedule(app, runId, 'reviewer');
    expect(pending).toBeDefined();
    expect(pending!.localOnly).toBe(true);
    expect(roleCalls).toBe(1);
    await server.close();
  });

  it('recovers the EXACT committed result (review identity) after a ledger result-write failure + stale recovery — marked as a replay (F5-3 slice-3 review round 3 H2)', async () => {
    // The receipt path: a SUCCESSFUL review whose ledger result update
    // failed — the recovery returns the EXACT committed result (the same
    // fields + review identity), never a fabricated reduced object, and
    // marks it as a replay.
    await makeAccount();
    const runId = setupExecutingRun([]);
    const fake = await useFakeReviewer(approvedReviewerResponse());
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({ now: () => ledgerNow });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // The dispatch SUCCEEDS (the review is applied + the run advances);
    // the ledger's result update fails (phase 3) -> the key keeps its
    // PENDING sentinel; the receipt was preserved at finalization.
    app.db.exec(
      `CREATE TRIGGER injected_ledger_result_failure BEFORE UPDATE ON idempotency_keys
       BEGIN SELECT RAISE(ABORT, 'injected ledger result update failure'); END`,
    );
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(500);
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    const invocations = listReviewerInvocations(app, { runId });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.status).toBe('completed');

    app.db.exec('DROP TRIGGER injected_ledger_result_failure');
    ledgerNow = new Date(ledgerNow.getTime() + 130_000);

    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as {
      status: string;
      applied: boolean;
      invocation?: { id: string };
      outcome?: string;
      reviewId?: number;
      duplicate: boolean;
    };
    // The EXACT committed result — the same fields + review identity —
    // marked as a replay (H2).
    expect(body.duplicate).toBe(true);
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.outcome).toBe('approved');
    expect(body.reviewId).toBeTypeOf('number');
    expect(body.invocation?.id).toBe(invocations[0]!.id);
    // ONE proposal-bearing send (the review call) — the recovery
    // re-sent nothing.
    const reviewCalls = fake
      .requests()
      .filter(
        (r) =>
          r.url.includes('/chat/completions') &&
          !['Call the probe_tool function now.', 'Return a JSON object.'].includes(
            (r.body as { messages?: { content?: string }[] } | undefined)?.messages?.[0]?.content ??
              '',
          ),
      );
    expect(reviewCalls).toHaveLength(1);
    await server.close();
  });

  it('the replay retains the review-time run snapshot + version after the operator accepts the proposal (F5-3 slice-3 review round 5 J1)', async () => {
    // J1: the recovered completed response must return the EXACT snapshot
    // produced by the review transition — never the run's current row. The
    // receipt is persisted IN the review's completion transaction (atomic
    // with the review + run transition), so a later operator acceptance
    // (which moves the run on) cannot leak into the recovered response.
    await makeAccount();
    const runId = setupExecutingRun([]);
    const fake = await useFakeReviewer(approvedReviewerResponse());
    let ledgerNow = new Date('2026-06-01T00:00:00.000Z');
    const server = await buildServer({ now: () => ledgerNow });
    const jar = await signIn(server);
    await toReviewing(server, jar, runId);

    // The review is dispatched + approved: the run advances to
    // awaiting_acceptance. Inject a failure on the ROUTE's outcome-receipt
    // write (the bridge UPDATE after dispatch) so the ledger holds NO
    // stored receipt — the same-key replay must recover the review-time
    // run snapshot from the completion transaction's durable snapshot
    // (J1), never the run's later current row.
    app.db.exec(
      `CREATE TRIGGER injected_receipt_write_failure BEFORE UPDATE ON reviewer_dispatch_bridge
       BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`,
    );
    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(500);
    // The review IS committed (the run snapshot is atomic with the review
    // commit); the run sits at awaiting_acceptance with its review-time
    // state version.
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
    const reviewTimeVersion = getRun(app, runId)!.stateVersion;
    const invocations = listReviewerInvocations(app, { runId });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.status).toBe('completed');

    app.db.exec('DROP TRIGGER injected_receipt_write_failure');
    ledgerNow = new Date(ledgerNow.getTime() + 130_000);

    // The operator accepts the analysis-only proposal through the NORMAL
    // acceptance endpoint: the run moves on (state + version advance).
    const proposal = listProposals(app, { runId }).at(-1)!;
    const acceptance = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload: { proposalDigest: proposal.proposalDigest },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(acceptance.statusCode).toBe(200);
    expect(getRun(app, runId)?.state).toBe('accepted');

    // The same-key replay: the ledger reaps the stale pending claim; the
    // re-apply recovers from the bridge — the receipt persisted in the
    // completion transaction carries the REVIEW-TIME snapshot + version.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const body = replay.json() as {
      status: string;
      applied: boolean;
      invocation?: { id: string };
      outcome?: string;
      reviewId?: number;
      duplicate: boolean;
      run?: { state: string; stateVersion: number };
    };
    // The replay retains the REVIEW-TIME state + version — never the later
    // accepted state — plus the original review ID, marked as a replay.
    expect(body.duplicate).toBe(true);
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.outcome).toBe('approved');
    expect(body.reviewId).toBeTypeOf('number');
    expect(body.invocation?.id).toBe(invocations[0]!.id);
    expect(body.run?.state).toBe('awaiting_acceptance');
    expect(body.run?.stateVersion).toBe(reviewTimeVersion);
    // ONE proposal-bearing send — the recovery re-sent nothing.
    const reviewCalls = fake
      .requests()
      .filter(
        (r) =>
          r.url.includes('/chat/completions') &&
          !['Call the probe_tool function now.', 'Return a JSON object.'].includes(
            (r.body as { messages?: { content?: string }[] } | undefined)?.messages?.[0]?.content ??
              '',
          ),
      );
    expect(reviewCalls).toHaveLength(1);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/review/cancel (F5-1 invocation cancellation)', () => {
  it('cancels the active invocation (operator recovery) without changing the run', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    // Drive to reviewing, then pre-claim an invocation at the data layer
    // (a stuck 'dispatched' invocation, e.g. after a crash mid-dispatch).
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'stuck-instance',
      },
      DEPS,
    );
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/cancel`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { invocation: { status: string }; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    // Round 3 (P1): the cancellation REQUEST is recorded ('cancelling' —
    // NON-terminal). A stuck invocation's remote outcome is unconfirmed —
    // the documented, explicitly authorized recovery decision (abandon)
    // terminalizes it; the cancel itself never does.
    expect(body.invocation.status).toBe('cancelling');
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    // The run state is NOT changed by the cancellation.
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('abandon: the documented recovery decision terminalizes a cancelling invocation (round 3, P1)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'stuck-instance',
      },
      DEPS,
    );
    // The cancellation request first ('cancelling' — non-terminal).
    const cancelRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/cancel`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancelRes.statusCode).toBe(200);
    const cancelBody = cancelRes.json() as { invocation: { id: string; status: string } };
    expect(cancelBody.invocation.status).toBe('cancelling');
    // The DOCUMENTED, explicitly authorized recovery decision terminalizes.
    // Round 4 (P2): the decision is BOUND to the invocation the operator
    // reviewed (invocationId required).
    const abandonRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: {
        reason: 'operator accepted the remote uncertainty; re-review is safe',
        invocationId: cancelBody.invocation.id,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(abandonRes.statusCode).toBe(200);
    const abandonBody = abandonRes.json() as {
      invocation: { status: string; failureReason: string | null };
    };
    expect(abandonBody.invocation.status).toBe('abandoned');
    expect(abandonBody.invocation.failureReason).toContain('operator accepted');
    // The run state is NOT changed by the decision.
    expect(getRun(app, runId)!.state).toBe('reviewing');
    await server.close();
  });

  it('abandon: refuses when there is no uncertain invocation (409)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'nothing to decide', invocationId: randomUUID() },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });

  it('abandon: strict body — unknown fields and missing reason are refused (400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const unknownRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'ok', extra: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(unknownRes.statusCode).toBe(400);
    const missingRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: {},
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(missingRes.statusCode).toBe(400);
    await server.close();
  });

  it('abandon: is session-guarded', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/review/abandon',
      payload: { reason: 'x' },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    await server.close();
  });

  it('abandon: 404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/review/abandon',
      payload: { reason: 'nothing to decide', invocationId: randomUUID() },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('abandon: refuses a non-object body (400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: ['not', 'an', 'object'],
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('abandon: a stale decision (the reviewed invocation settled; a NEW one is uncertain) is refused — the new invocation is NOT abandoned (round 4, P2)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const claim = (serviceInstance: string): string =>
      claimReviewerInvocation(
        app,
        {
          runId,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          planRevisionId: proposal.planRevisionId,
          role: 'reviewer',
          routeAlias: 'fake-local',
          routeModel: 'fake-model',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          serviceInstance,
        },
        DEPS,
      ).id;

    // Invocation A: the operator requested cancellation ('cancelling'),
    // THEN it settled (observed response -> 'cancelled') after the operator
    // prepared a decision against it; invocation B then becomes uncertain.
    const invocationA = claim('instance-a');
    requestReviewerCancellation(app, invocationA, DEPS);
    cancelReviewerInvocation(app, invocationA, DEPS);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    const invocationB = claim('instance-b');
    markUncertainReviewerInvocation(
      app,
      invocationB,
      { localSettlementReason: 'local_timeout: test' },
      DEPS,
    );

    // The STALE decision (targeting A) is REFUSED — B is NOT abandoned.
    const staleRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: {
        reason: 'decision prepared against A before it settled',
        invocationId: invocationA,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(staleRes.statusCode).toBe(409);
    expect(
      listReviewerInvocations(app, { runId }).find((row) => row.id === invocationB)?.status,
    ).toBe('uncertain');

    // The decision BOUND to B (the current barrier holder) succeeds.
    const boundRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: {
        reason: 'decision bound to the current uncertain invocation',
        invocationId: invocationB,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(boundRes.statusCode).toBe(200);
    expect(
      (boundRes.json() as { invocation: { id: string; status: string } }).invocation.status,
    ).toBe('abandoned');
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    await server.close();
  });

  it('abandon: a duplicate key with a CHANGED intent (different invocationId) conflicts (409) — never a silent replay against a different invocation (round 4, P2)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocationA = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'instance-a',
      },
      DEPS,
    ).id;
    requestReviewerCancellation(app, invocationA, DEPS);

    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'first decision', invocationId: invocationA },
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // Same key, DIFFERENT invocationId: the intent changed — a conflict,
    // never a replay against a different invocation.
    const changed = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'first decision', invocationId: randomUUID() },
      headers: mutationHeaders(jar, key),
    });
    expect(changed.statusCode).toBe(409);
    // Same key, SAME intent: the original result replays (duplicate).
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'first decision', invocationId: invocationA },
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    await server.close();
  });

  it('the run detail exposes the cancelling/uncertain invocation — the recovery target stays visible after cancellation/uncertainty/restart (round 4, P2)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    // Cancellation requested: the recovery target ('cancelling') stays
    // visible in the run detail (a dispatched-only view made it vanish).
    requestReviewerCancellation(app, invocation.id, DEPS);
    const cancelling = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(cancelling.statusCode).toBe(200);
    const cancellingBody = cancelling.json() as {
      reviewerInvocation?: { id: string; status: string };
    };
    expect(cancellingBody.reviewerInvocation?.id).toBe(invocation.id);
    expect(cancellingBody.reviewerInvocation?.status).toBe('cancelling');
    // Durable uncertainty: the target stays visible as 'uncertain'.
    markUncertainReviewerInvocation(
      app,
      invocation.id,
      { localSettlementReason: 'local_abort: test' },
      DEPS,
    );
    const uncertain = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(uncertain.statusCode).toBe(200);
    const uncertainBody = uncertain.json() as {
      reviewerInvocation?: { id: string; status: string };
    };
    expect(uncertainBody.reviewerInvocation?.id).toBe(invocation.id);
    expect(uncertainBody.reviewerInvocation?.status).toBe('uncertain');
    await server.close();
  });

  it('the run detail exposes the barrier-holding invocation after the run leaves reviewing — the public cancel route, the bound recovery decision, no leak (round 5, P2)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    // Baseline: reviewing + a dispatched holder -> visible.
    const base = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(base.statusCode).toBe(200);
    expect((base.json() as { reviewerInvocation?: { id: string } }).reviewerInvocation?.id).toBe(
      invocation.id,
    );

    // The PUBLIC run-cancel route: reviewing -> cancelled while the reviewer
    // invocation holds the barrier (the edge the finding names). A terminal
    // run NEVER implies the external invocation settled.
    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: {
        expectedStateVersion: live.stateVersion,
        reason: 'operator cancellation with a reviewer call in flight',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');

    // Session guard first: an anonymous caller gets 401 — no recovery-target
    // leak on the cancelled run.
    const anonymous = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
    });
    expect(anonymous.statusCode).toBe(401);

    // The cancelled run STILL exposes the barrier-holding invocation (the
    // round-4 state gate made the recovery target disappear here).
    const afterCancel = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(afterCancel.statusCode).toBe(200);
    const afterCancelBody = afterCancel.json() as {
      run: { state: string };
      reviewerInvocation?: { id: string; status: string };
    };
    expect(afterCancelBody.run.state).toBe('cancelled');
    expect(afterCancelBody.reviewerInvocation?.id).toBe(invocation.id);
    // D5 (F5-3 slice 4): the run-cancel boundary REQUESTS cancellation of
    // the dispatched invocation (dispatched -> cancelling, NON-terminal) —
    // the cancellation request stands; a terminal run never implies the
    // external call settled.
    expect(afterCancelBody.reviewerInvocation?.status).toBe('cancelling');

    // Unconfirmed outcome (the call settled locally without an observed
    // response): the target stays visible as 'uncertain' — the field claims
    // the barrier holder only, never remote settlement.
    markUncertainReviewerInvocation(
      app,
      invocation.id,
      { localSettlementReason: 'local_timeout: the call settled without an observed response' },
      DEPS,
    );
    const afterUncertain = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(afterUncertain.statusCode).toBe(200);
    const afterUncertainBody = afterUncertain.json() as {
      reviewerInvocation?: { id: string; status: string };
    };
    expect(afterUncertainBody.reviewerInvocation?.id).toBe(invocation.id);
    expect(afterUncertainBody.reviewerInvocation?.status).toBe('uncertain');

    // The invocation-bound recovery decision works on the cancelled run; a
    // STALE decision is refused (the round-4 binding invariant).
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: { reason: 'stale decision', invocationId: randomUUID() },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(stale.statusCode).toBe(409);
    const bound = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/abandon`,
      payload: {
        reason: 'operator accepted the remote uncertainty; re-review is safe',
        invocationId: invocation.id,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(bound.statusCode).toBe(200);
    expect((bound.json() as { invocation: { status: string } }).invocation.status).toBe(
      'abandoned',
    );

    // No barrier holder anymore: the field is omitted (cancelled run).
    const afterAbandon = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(afterAbandon.statusCode).toBe(200);
    expect(
      (afterAbandon.json() as { reviewerInvocation?: unknown }).reviewerInvocation,
    ).toBeUndefined();
    expect(getRun(app, runId)?.state).toBe('cancelled');
    await server.close();
  });

  it('a PAUSED run keeps the recovery target visible (round 5, P2; the lifecycle edge reviewing -> paused exists)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    // The run pauses (the cycle-cap/outage edge) while the invocation holds
    // the barrier: the recovery target stays visible on the paused run.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'reviewer outage pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );
    const paused = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(paused.statusCode).toBe(200);
    const pausedBody = paused.json() as {
      run: { state: string };
      reviewerInvocation?: { id: string; status: string };
    };
    expect(pausedBody.run.state).toBe('paused');
    expect(pausedBody.reviewerInvocation?.id).toBe(invocation.id);
    expect(pausedBody.reviewerInvocation?.status).toBe('dispatched');
    // An unconfirmed settlement on the paused run: still visible as uncertain.
    markUncertainReviewerInvocation(
      app,
      invocation.id,
      { localSettlementReason: 'local_timeout: test' },
      DEPS,
    );
    const pausedUncertain = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(pausedUncertain.statusCode).toBe(200);
    const pausedUncertainBody = pausedUncertain.json() as {
      run: { state: string };
      reviewerInvocation?: { id: string; status: string };
    };
    expect(pausedUncertainBody.run.state).toBe('paused');
    expect(pausedUncertainBody.reviewerInvocation?.id).toBe(invocation.id);
    expect(pausedUncertainBody.reviewerInvocation?.status).toBe('uncertain');
    await server.close();
  });

  it('the recovery target survives a service restart and stays visible in the run detail — combined with PUBLIC cancellation (round 5 P2 + round 6 non-blocking gap)', async () => {
    // PHASE A — seed a FILE-backed database (the in-memory test database
    // cannot survive a reopen): account + reviewing run + a claimed
    // invocation, then CANCEL THE RUN through the PUBLIC cancel route
    // (reviewing -> cancelled while the invocation holds the barrier) and
    // record the unconfirmed local settlement ('uncertain'). Public
    // cancellation, restart and recovery are combined in ONE scenario — the
    // previous round's non-reviewing restart case (round 6 review note).
    const dbPath = join(sandboxRoot, 'p2-restart.sqlite');
    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    await makeAccount();
    const projId = Number(
      app
        .statement(
          "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
        )
        .run(projectRoot).lastInsertRowid,
    );
    const localCardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
        )
        .run(projId).lastInsertRowid,
    );
    let seeded = createRun(app, { cardId: localCardId, projectId: projId, goal: 'feature' }, DEPS);
    seeded = transitionRun(
      app,
      seeded.id,
      { to: 'planning', expectedStateVersion: seeded.stateVersion },
      DEPS,
    );
    // A command-less plan (the proposal step's fixture convention): the
    // proposal gate requires every planned command resolved first.
    const revision = savePlanRevision(
      app,
      { runId: seeded.id, plan: { ...basePlan(), commands: [] } },
      DEPS,
    );
    freezePlanRevision(app, seeded.id, revision.revision, DEPS);
    seeded = transitionRun(
      app,
      seeded.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: seeded.stateVersion },
      DEPS,
    );
    seeded = transitionRun(
      app,
      seeded.id,
      { to: 'executing', expectedStateVersion: seeded.stateVersion },
      DEPS,
    );
    const seededProposal = submitRunProposal(
      app,
      seeded.id,
      { analysisResult: { summary: 'x' } },
      DEPS,
    ).proposal;
    const seededInvocation = claimReviewerInvocation(
      app,
      {
        runId: seeded.id,
        proposalId: seededProposal.id,
        proposalDigest: seededProposal.proposalDigest,
        planRevisionId: revision.id,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'crashed-instance',
      },
      DEPS,
    );
    // PUBLIC cancellation: reviewing -> cancelled while the invocation holds
    // the barrier (the cancel route does NOT terminalize the invocation — a
    // terminal run never implies the external call settled).
    const server = await buildServer();
    const jar = await signIn(server);
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(seeded.id)}/cancel`,
      payload: {
        expectedStateVersion: getRun(app, seeded.id)!.stateVersion,
        reason: 'operator cancellation with a reviewer call in flight',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');
    // The unconfirmed local settlement: the invocation is 'uncertain'.
    markUncertainReviewerInvocation(
      app,
      seededInvocation.id,
      { localSettlementReason: 'local_timeout: the call settled without an observed response' },
      DEPS,
    );
    await server.close();
    app.close();

    // PHASE B — RESTART: reopen the database, rebuild the service, sign in
    // and repeat the GET. The recovery target is STILL visible on the
    // CANCELLED (non-reviewing) run — durable state; a restart never assumes
    // the remote settled.
    app = openDatabase({ path: dbPath });
    const reopened = await buildServer();
    const reopenedJar = await signIn(reopened);
    const detail = await reopened.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(seeded.id)}`,
      headers: headersWith(reopenedJar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      run: { state: string };
      reviewerInvocation?: { id: string; status: string };
    };
    expect(body.run.state).toBe('cancelled');
    expect(body.reviewerInvocation?.id).toBe(seededInvocation.id);
    expect(body.reviewerInvocation?.status).toBe('uncertain');
    // The bound recovery decision works after the restart on the cancelled
    // run; a stale one is refused (the round-4 binding invariant spans the
    // restart).
    const stale = await reopened.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(seeded.id)}/review/abandon`,
      payload: { reason: 'stale decision after restart', invocationId: randomUUID() },
      headers: mutationHeaders(reopenedJar, randomUUID()),
    });
    expect(stale.statusCode).toBe(409);
    const bound = await reopened.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(seeded.id)}/review/abandon`,
      payload: {
        reason: 'restart orphan: operator accepted the remote uncertainty',
        invocationId: seededInvocation.id,
      },
      headers: mutationHeaders(reopenedJar, randomUUID()),
    });
    expect(bound.statusCode).toBe(200);
    expect((bound.json() as { invocation: { status: string } }).invocation.status).toBe(
      'abandoned',
    );
    // No barrier holder anymore: the field is omitted (cancelled run).
    const after = await reopened.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(seeded.id)}`,
      headers: headersWith(reopenedJar),
    });
    expect(after.statusCode).toBe(200);
    expect((after.json() as { reviewerInvocation?: unknown }).reviewerInvocation).toBeUndefined();
    await reopened.close();
  });

  it('refuses when no invocation is active (400)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review/cancel`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('404s an unknown run (resource check first)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/review/cancel',
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('is session-guarded', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/review/cancel',
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/cancel (F5-3 slice-4 D5 cancellation integration)', () => {
  // D5: user cancellation marks pending schedule rows `cancelled` (stops
  // future retries — ADR 0008) AND requests cancellation of any `dispatched`
  // invocation (F5-1 cancelReviewerInvocation: dispatched -> cancelling,
  // NON-terminal). A late response from a cancelled/lapsed invocation cannot
  // advance state (F5-1 gates preserved); a cancelled schedule never
  // dispatches. An `uncertain` invocation stays barrier-owned (the documented
  // abandonment/recovery path resolves it). A terminal run NEVER implies the
  // external call settled.

  /** Drive a reviewing run + return its current proposal. */
  async function reviewingWithProposal(
    server: FastifyInstance,
    jar: Jar,
    runId: number,
  ): Promise<{ id: string; proposalDigest: string; planRevisionId: number }> {
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const proposal = getProposal(app, listProposals(app, { runId })[0]!.id);
    return {
      id: proposal.id,
      proposalDigest: proposal.proposalDigest,
      planRevisionId: proposal.planRevisionId,
    };
  }

  function claimFor(proposal: {
    id: string;
    proposalDigest: string;
    planRevisionId: number;
  }): string {
    return claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    ).id;
  }

  // `runId` is set by the test before calling claimFor (the helper reads it).
  let runId = 0;

  it('cancel before a retry fires — the pending schedule is cancelled and NEVER dispatches (D5)', async () => {
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposal = await reviewingWithProposal(server, jar, runId);
    // A pending retry schedule (attempt 2), already DUE.
    const schedule = scheduleRetry(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        nextAttemptAt: Date.now() - 1_000,
        windowStartAt: Date.now() - 1_000,
        failureCode: 'probe_error',
      },
      DEPS,
    );
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeDefined();

    // The PUBLIC run-cancel route: the pending schedule is cancelled.
    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: live.stateVersion, reason: 'operator cancellation' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');
    expect(getRetrySchedule(app, schedule.id)?.status).toBe('cancelled');
    expect(getPendingRetrySchedule(app, runId, 'reviewer')).toBeUndefined();

    // The scheduler NEVER dispatches the cancelled row (even though it is
    // due): no retry invocation is claimed.
    await processDueRetries(app, Date.now(), { actor: 'owner' });
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    expect(getRetrySchedule(app, schedule.id)?.status).toBe('cancelled');
    await server.close();
  });

  it('cancel mid-dispatch — the dispatched invocation moves to cancelling (the request stands; the run is cancelled) (D5)', async () => {
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposal = await reviewingWithProposal(server, jar, runId);
    const invocationId = claimFor(proposal);

    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: {
        expectedStateVersion: live.stateVersion,
        reason: 'operator cancellation mid-dispatch',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');
    // The cancellation REQUEST stands ('cancelling' — NON-terminal): a
    // terminal run never implies the external call settled.
    expect(
      listReviewerInvocations(app, { runId }).find((row) => row.id === invocationId)?.status,
    ).toBe('cancelling');
    await server.close();
  });

  it('an uncertain invocation stays barrier-owned — run-cancel leaves it for the abandonment path (D5)', async () => {
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposal = await reviewingWithProposal(server, jar, runId);
    const invocationId = claimFor(proposal);
    markUncertainReviewerInvocation(
      app,
      invocationId,
      { localSettlementReason: 'local_timeout: the call settled without an observed response' },
      DEPS,
    );

    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: live.stateVersion, reason: 'operator cancellation' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');
    // The uncertain invocation is NOT cancelled/cancelling by run-cancel —
    // the F5-1 barrier owns it (the abandonment/recovery path resolves it).
    expect(
      listReviewerInvocations(app, { runId }).find((row) => row.id === invocationId)?.status,
    ).toBe('uncertain');
    await server.close();
  });

  it('run-cancel with no active invocation succeeds (nothing to cancel) (D5)', async () => {
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await reviewingWithProposal(server, jar, runId);
    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: live.stateVersion, reason: 'operator cancellation' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json() as { run: { state: string } }).run.state).toBe('cancelled');
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    await server.close();
  });

  it('K4: a stale-version run-cancel rejection (rollback) does NOT abort the in-flight retry call', async () => {
    // Round-1 K4: the run-cancel route's in-flight abort is DEFERRED to AFTER
    // the cancellation transaction COMMITS. A STALE expectedStateVersion makes
    // the run transition 409 -> the cancellation transaction ROLLS BACK -> the
    // deferred abort never runs -> the live retry call keeps running. (The
    // pre-fix code aborted the controller INSIDE the transaction, so a
    // rolled-back cancellation still killed the live call.)
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposal = await reviewingWithProposal(server, jar, runId);
    // A fake reviewer: the probe target + the role-call passthrough.
    const approvedReview = JSON.stringify({
      schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
      outcome: 'approved',
      findings: [],
      observedCheckIds: [],
    });
    const fake = await startLitellmFake({ responseText: approvedReview });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    const settingsRevision = loadProviderSettings(app)!.revision;
    // A DUE retry schedule for the run's current candidate.
    scheduleRetry(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision,
        nextAttemptAt: Date.now() - 1000,
        windowStartAt: Date.now() - 1000,
        failureCode: 'probe_error',
      },
      DEPS,
    );

    // A gated role-call transport that TRACKS whether the in-flight call's
    // abort signal fires. It blocks until released, then passes through to the
    // fake (the review completes). The signal it receives is the dispatch's
    // controller signal (composed with the timeout) — exactly the handle the
    // run-cancel abort targets.
    let callAborted = false;
    let markEntered!: () => void;
    let markReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      markReleased = resolve;
    });
    const gatedAbortFetch: typeof fetch = async (input, init) => {
      const signal = init?.signal;
      if (signal !== undefined && signal !== null) {
        if (signal.aborted) {
          callAborted = true;
        } else {
          signal.addEventListener(
            'abort',
            () => {
              callAborted = true;
            },
            { once: true },
          );
        }
      }
      markEntered();
      await released;
      return fetch(input, { ...init, signal: undefined });
    };

    // Start the retry re-dispatch; the role call blocks at the gate (the
    // invocation is 'dispatched' + its controller is registered).
    const processPromise = processDueRetries(app, Date.now(), {
      actor: 'owner',
      providerDeps: { fetchImpl: gatedAbortFetch },
    });
    await entered;

    // The PUBLIC run-cancel route with a STALE expectedStateVersion: the run
    // transition 409s -> the whole cancellation transaction ROLLS BACK.
    const live = getRun(app, runId)!;
    const cancel = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: live.stateVersion - 1, reason: 'stale cancellation' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancel.statusCode).toBe(409);
    // Let any (synchronous) abort event settle before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // K4: the rolled-back cancellation must NOT have aborted the in-flight
    // call — the abort is deferred to AFTER the commit, which never happened.
    expect(callAborted).toBe(false);
    // The cancellation rolled back: the run is still reviewing (not cancelled).
    expect(getRun(app, runId)?.state).toBe('reviewing');

    // Release the gate; the retry call completes through the fake (cleanup).
    markReleased();
    await processPromise;
    await server.close();
  });

  it('K4 (round 8): a run.cancel ledger INSERT failure after apply does NOT abort the in-flight retry call — and a committed cancel still aborts it', async () => {
    // Round-8 P2 (finding 1): the run-cancel route aborted the in-flight call
    // from INSIDE runIdempotent's apply callback — which runs inside the
    // LEDGER write transaction (the nested cancellation transaction does not
    // commit independently). A ledger result-write or final-COMMIT failure
    // therefore rolled the cancellation back WHILE the live call was already
    // aborted. The abort must run only AFTER runIdempotent returns
    // successfully. This regression injects a run.cancel LEDGER INSERT
    // failure after apply: the call stays live + the database is unchanged;
    // then (trigger dropped) a committed cancel STILL aborts the owned call.
    await makeAccount();
    runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const proposal = await reviewingWithProposal(server, jar, runId);
    // A fake reviewer: the probe target + the role-call passthrough.
    const approvedReview = JSON.stringify({
      schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
      outcome: 'approved',
      findings: [],
      observedCheckIds: [],
    });
    const fake = await startLitellmFake({ responseText: approvedReview });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    const settingsRevision = loadProviderSettings(app)!.revision;
    // A DUE retry schedule for the run's current candidate.
    const schedule = scheduleRetry(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        attemptNumber: 2,
        phase: 'retry',
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        localOnly: false,
        settingsRevision,
        nextAttemptAt: Date.now() - 1000,
        windowStartAt: Date.now() - 1000,
        failureCode: 'probe_error',
      },
      DEPS,
    );

    // A gated role-call transport tracking whether the in-flight call's abort
    // signal fires (the same probe as the K4 stale-version test).
    let callAborted = false;
    let markEntered!: () => void;
    let markReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      markReleased = resolve;
    });
    const gatedAbortFetch: typeof fetch = async (input, init) => {
      const signal = init?.signal;
      if (signal !== undefined && signal !== null) {
        if (signal.aborted) {
          callAborted = true;
        } else {
          signal.addEventListener(
            'abort',
            () => {
              callAborted = true;
            },
            { once: true },
          );
        }
      }
      markEntered();
      await released;
      return fetch(input, { ...init, signal: undefined });
    };

    // Start the retry re-dispatch; the role call blocks at the gate (the
    // invocation is 'dispatched' + its controller is registered).
    const processPromise = processDueRetries(app, Date.now(), {
      actor: 'owner',
      providerDeps: { fetchImpl: gatedAbortFetch },
    });
    await entered;
    const invocationId = listReviewerInvocations(app, { runId })[0]!.id;

    try {
      // INJECT the fault at the EXACT boundary the fix moves: the run.cancel
      // LEDGER INSERT (idempotency_keys) — which runs AFTER apply (the
      // cancellation writes) inside the ledger write transaction.
      app
        .statement(
          `CREATE TRIGGER injected_ledger_failure BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'injected ledger insert failure'); END`,
        )
        .run();

      // The PUBLIC run-cancel route with a VALID expectedStateVersion: apply
      // executes (the cancellation writes succeed), then the ledger INSERT
      // fails -> the WHOLE ledger transaction rolls back -> 500.
      const live = getRun(app, runId)!;
      const failed = await server.inject({
        method: 'POST',
        url: `/api/v1/runs/${String(runId)}/cancel`,
        payload: {
          expectedStateVersion: live.stateVersion,
          reason: 'ledger-failure cancellation',
        },
        headers: mutationHeaders(jar, randomUUID()),
      });
      expect(failed.statusCode).toBe(500);
      // Let any (synchronous) abort event settle before asserting.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The rolled-back cancellation must NOT have aborted the in-flight
      // call — the abort runs only AFTER runIdempotent returns successfully.
      expect(callAborted).toBe(false);
      // The database is UNCHANGED: the run is still reviewing (not
      // cancelled), the invocation is still dispatched (the cancellation
      // request rolled back), the schedule is still dispatched (not
      // cancelled).
      expect(getRun(app, runId)?.state).toBe('reviewing');
      expect(
        listReviewerInvocations(app, { runId }).find((row) => row.id === invocationId)?.status,
      ).toBe('dispatched');
      expect(getRetrySchedule(app, schedule.id)?.status).toBe('dispatched');

      // DROP the trigger; a COMMITTED cancel STILL aborts the owned call.
      app.statement('DROP TRIGGER injected_ledger_failure').run();
      const committed = await server.inject({
        method: 'POST',
        url: `/api/v1/runs/${String(runId)}/cancel`,
        payload: { expectedStateVersion: live.stateVersion, reason: 'committed cancellation' },
        headers: mutationHeaders(jar, randomUUID()),
      });
      expect(committed.statusCode).toBe(200);
      expect((committed.json() as { run: { state: string } }).run.state).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The committed cancellation aborts the owned in-flight call.
      expect(callAborted).toBe(true);
      expect(getRetrySchedule(app, schedule.id)?.status).toBe('cancelled');
    } finally {
      // Release the gate so a failing assertion cannot strand the operation.
      markReleased();
      await processPromise;
      app.statement('DROP TRIGGER IF EXISTS injected_ledger_failure').run();
    }
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/acceptance (F4.6b worker acceptance step)', () => {
  /** Drive an executing run to `awaiting_acceptance` (proposal + VERIFIED
   *  approved review) + return the proposal digest. F5-1: awaiting_acceptance
   *  is reached only through a verified approved review — the service-owned
   *  chain is built at the data layer here (exactly what the dispatch
   *  module produces; the dispatch flow itself is covered by the review
   *  route tests + review-dispatch.test.ts). */
  async function toAccepting(server: FastifyInstance, jar: Jar, runId: number): Promise<string> {
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: 'approved' }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId: proposal.id,
        invocationId: invocation.id,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    const run = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: run.stateVersion,
        reason: 'verified review approved',
      },
      DEPS,
    );
    return proposal.proposalDigest;
  }

  it('refuses acceptance without a verified approved review (409) — the outcome-aware gate', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    // A proposal WITHOUT any review: awaiting_acceptance is forced at the
    // data layer, but the acceptance route's verified-review gate must
    // still refuse (no partial acceptance path).
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const run = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'awaiting_acceptance',
        expectedStateVersion: run.stateVersion,
        reason: 'unverified transition (test)',
      },
      DEPS,
    );
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/acceptance`,
      payload: { proposalDigest: proposal.proposalDigest },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    expect(getRun(app, runId)!.state).toBe('awaiting_acceptance');
    await server.close();
  });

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

describe('F5-2 cycle-cap routes (GET cycle-cap / POST cycle-decisions)', () => {
  /**
   * Drive an executing run to a CYCLE-CAP PAUSE at the data layer (the
   * same convention as the acceptance describe's `toAccepting`): the
   * worker/proposal route assembles the proposal, then the verified
   * changes_requested chain is built exactly as the dispatch module
   * produces it (claim -> complete -> verified review), the budget is
   * consumed, the run pauses at the cap and the cap_reached marker is
   * recorded. Returns the proposal digest + id.
   */
  async function toCapPaused(
    server: FastifyInstance,
    jar: Jar,
    runId: number,
  ): Promise<{ proposalId: string; proposalDigest: string }> {
    const proposalRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/proposal`,
      payload: { analysisResult: { summary: 'done' } },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(proposalRes.statusCode).toBe(200);
    const proposal = getProposal(
      app,
      (proposalRes.json() as { proposal: { id: string } }).proposal.id,
    );
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'test-instance',
      },
      DEPS,
    );
    completeReviewerInvocation(
      app,
      invocation.id,
      { result: JSON.stringify({ outcome: 'changes_requested' }) },
      DEPS,
    );
    recordVerifiedReview(
      app,
      {
        proposalId: proposal.id,
        invocationId: invocation.id,
        outcome: 'changes_requested',
        findings: [{ severity: 'warning', message: 'naming could mislead' }],
        observedCheckIds: [],
        limitations: 'integration checks were not run',
      },
      DEPS,
    );
    // The dispatch moves the candidate to under_review BEFORE the cap
    // check (the real finalize path) — the fixture matches it.
    transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
    // Consume the run-level budget + pause at the cap with the marker.
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
    const run = getRun(app, runId)!;
    const paused = transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: run.stateVersion,
        reason: 'review-cycle budget exhausted — cycle-cap pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'owner',
      runId,
      payload: {
        runId,
        proposalId: proposal.id,
        consumed: 4,
        baseBudget: 4,
        effectiveBudget: 4,
        // P2-D: the marker binds to the ACTUAL pause transition (the
        // state version the pause produced).
        pausedAtVersion: paused.stateVersion,
      },
    });
    return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
  }

  it('GET cycle-cap is session-guarded and 404s an unknown run', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({ method: 'GET', url: '/api/v1/runs/1/cycle-cap' });
    expect(anonymous.statusCode).toBe(401);
    const jar = await signIn(server);
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/cycle-cap',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it('GET cycle-cap serves the confirmation content at a cap pause', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/cycle-cap`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      available: boolean;
      proposal?: { proposalDigest: string };
      consumed?: number;
      baseBudget?: number;
      cycleExtension?: number;
      effectiveBudget?: number;
      review?: { findings?: unknown[]; limitations?: string | null };
      failedChecks?: unknown[];
      skippedChecks?: unknown[];
      decisions?: unknown[];
    };
    expect(body.available).toBe(true);
    expect(body.proposal?.proposalDigest).toBe(candidate.proposalDigest);
    expect(body.consumed).toBe(4);
    expect(body.baseBudget).toBe(4);
    expect(body.cycleExtension).toBe(0);
    expect(body.effectiveBudget).toBe(4);
    // The confirmation shows the specific findings + limitations.
    expect(body.review?.findings).toHaveLength(1);
    expect(body.review?.limitations).toContain('integration checks');
    expect(body.failedChecks).toEqual([]);
    expect(body.skippedChecks).toEqual([]);
    expect(body.decisions).toEqual([]);
    await server.close();
  });

  it('GET cycle-cap reports unavailable (with a reason) for a non-cap run', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/cycle-cap`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { available: boolean; reason?: string };
    expect(body.available).toBe(false);
    expect(body.reason).toBeTruthy();
    await server.close();
  });

  it('POST cycle-decisions continue: +1 counted extension, the run resumes executing', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const version = getRun(app, runId)!.stateVersion;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: {
        decision: 'continue',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: version,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      decision: { kind: string; decision: string; targetDigest: string };
      run: { state: string; cycleExtension: number };
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.decision.kind).toBe('cycle');
    expect(body.decision.decision).toBe('continue');
    expect(body.decision.targetDigest).toBe(candidate.proposalDigest);
    expect(body.run.state).toBe('executing');
    expect(body.run.cycleExtension).toBe(1);
    expect(getRun(app, runId)!.state).toBe('executing');
    expect(getRun(app, runId)!.cycleExtension).toBe(1);
    await server.close();
  });

  it('POST cycle-decisions reject: the proposal is rejected and the run terminates', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const version = getRun(app, runId)!.stateVersion;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: {
        decision: 'reject',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: version,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { run: { state: string } }).run.state).toBe('rejected');
    expect(getRun(app, runId)!.state).toBe('rejected');
    expect(getProposal(app, candidate.proposalId).status).toBe('rejected');
    await server.close();
  });

  it('POST cycle-decisions accept-unresolved: the consent acceptance persists the consent + confers no provenance', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const version = getRun(app, runId)!.stateVersion;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: {
        decision: 'accept-unresolved',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: version,
        reason: 'the findings are accepted as-is',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { run: { state: string } }).run.state).toBe('accepted');
    expect(getRun(app, runId)!.state).toBe('accepted');
    // The review stays changes_requested — no verified provenance is
    // conferred; the proposal stays under_review.
    expect(getProposal(app, candidate.proposalId).status).toBe('under_review');
    // The consent decision is persisted, digest-bound, with the reason.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const decisions = (
      detail.json() as {
        decisions: Array<{ kind: string; decision: string; reason: string | null }>;
      }
    ).decisions;
    const cycle = decisions.find((entry) => entry.kind === 'cycle');
    expect(cycle?.decision).toBe('accept-unresolved');
    expect(cycle?.reason).toContain('explicit consent');
    expect(cycle?.reason).toContain('the findings are accepted as-is');
    await server.close();
  });

  it('POST cycle-decisions refuses a stale digest and a stale version (409)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const version = getRun(app, runId)!.stateVersion;
    const staleDigest = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: { decision: 'reject', targetDigest: 'stale', expectedRunVersion: version },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(staleDigest.statusCode).toBe(409);
    const staleVersion = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: {
        decision: 'reject',
        targetDigest: candidate.proposalDigest,
        expectedRunVersion: version - 1,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(staleVersion.statusCode).toBe(409);
    // Nothing applied: the run is still paused at the cap.
    expect(getRun(app, runId)!.state).toBe('paused');
    await server.close();
  });

  it('POST cycle-decisions is session-guarded, CSRF-gated and strict-bodied', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/cycle-decisions',
      payload: { decision: 'continue', targetDigest: 'x', expectedRunVersion: 1 },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    const jar = await signIn(server);
    // Signed in, no CSRF header: refused.
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/cycle-decisions',
      payload: { decision: 'continue', targetDigest: 'x', expectedRunVersion: 1 },
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(noCsrf.statusCode).toBe(403);
    // Unknown field: refused (never stripped).
    const unknownField = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/cycle-decisions',
      payload: { decision: 'continue', targetDigest: 'x', expectedRunVersion: 1, extra: true },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(unknownField.statusCode).toBe(400);
    const malformedBody = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/cycle-decisions',
      payload: [],
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(malformedBody.statusCode).toBe(400);
    const missingRun = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999999/cycle-decisions',
      payload: { decision: 'continue', targetDigest: 'x', expectedRunVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(missingRun.statusCode).toBe(404);
    await server.close();
  });

  it('POST cycle-decisions: a duplicate key replays; a changed intent with the same key conflicts', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const candidate = await toCapPaused(server, jar, runId);
    const version = getRun(app, runId)!.stateVersion;
    const key = randomUUID();
    const payload = {
      decision: 'continue',
      targetDigest: candidate.proposalDigest,
      expectedRunVersion: version,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    // Same key, SAME intent: the original result replays.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    // Same key, CHANGED intent (a different digest): a conflict, never a
    // silent replay against a different proposal.
    const changed = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cycle-decisions`,
      payload: { ...payload, targetDigest: randomUUID() },
      headers: mutationHeaders(jar, key),
    });
    expect(changed.statusCode).toBe(409);
    await server.close();
  });

  it('the run detail exposes fixCycle during a fix cycle (full findings + operations + cycle state) and omits it otherwise', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    // No review yet: the additive field is absent.
    const before = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(before.statusCode).toBe(200);
    expect((before.json() as { fixCycle?: unknown }).fixCycle).toBeUndefined();
    // Drive to the cap pause (the verified changes_requested review is
    // recorded): the fix-cycle delivery context is now present with the
    // full findings + the current proposal's operations + cycle state.
    await toCapPaused(server, jar, runId);
    const during = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(during.statusCode).toBe(200);
    const body = during.json() as {
      fixCycle?: {
        proposalDigest: string;
        findings?: unknown[];
        limitations?: string | null;
        operations?: unknown[];
        consumed?: number;
        effectiveBudget?: number;
      };
    };
    expect(body.fixCycle).toBeDefined();
    expect(body.fixCycle?.findings).toHaveLength(1);
    expect(body.fixCycle?.limitations).toContain('integration checks');
    expect(Array.isArray(body.fixCycle?.operations)).toBe(true);
    expect(body.fixCycle?.consumed).toBe(4);
    expect(body.fixCycle?.effectiveBudget).toBe(4);
    await server.close();
  });

  it('POST resume refuses an ACTIVE cycle-cap pause (P2-1) and allows ordinary pauses', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    await toCapPaused(server, jar, runId);
    const capVersion = getRun(app, runId)!.stateVersion;
    // The cap pause exits ONLY through a cycle decision — resume 409s.
    const refused = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/resume`,
      payload: { expectedStateVersion: capVersion },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(refused.statusCode).toBe(409);
    expect(getRun(app, runId)!.state).toBe('paused');
    // An ORDINARY pause (not a cap pause) still resumes normally.
    let ordinary = createRun(app, { cardId, projectId, goal: 'ordinary' }, DEPS);
    ordinary = transitionRun(
      app,
      ordinary.id,
      { to: 'planning', expectedStateVersion: ordinary.stateVersion },
      DEPS,
    );
    ordinary = transitionRun(
      app,
      ordinary.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: ordinary.stateVersion },
      DEPS,
    );
    ordinary = transitionRun(
      app,
      ordinary.id,
      { to: 'executing', expectedStateVersion: ordinary.stateVersion },
      DEPS,
    );
    ordinary = transitionRun(
      app,
      ordinary.id,
      {
        to: 'paused',
        expectedStateVersion: ordinary.stateVersion,
        resumeState: 'executing',
        reason: 'explicit pause',
      },
      DEPS,
    );
    const resumed = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(ordinary.id)}/resume`,
      payload: { expectedStateVersion: ordinary.stateVersion },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(resumed.statusCode).toBe(200);
    expect(getRun(app, ordinary.id)!.state).toBe('executing');
    await server.close();
  });

  it('the run detail exposes the cycleCapPause classification (P2-1)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const jar = await signIn(server);
    const before = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect((before.json() as { cycleCapPause: boolean }).cycleCapPause).toBe(false);
    await toCapPaused(server, jar, runId);
    const during = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect((during.json() as { cycleCapPause: boolean }).cycleCapPause).toBe(true);
    await server.close();
  });

  it('GET fix-cycle/diff is session-guarded, 404s an unknown run, and serves the bound proposal (P2-3)', async () => {
    await makeAccount();
    const runId = setupExecutingRun([]);
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
    });
    expect(anonymous.statusCode).toBe(401);
    const jar = await signIn(server);
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/fix-cycle/diff',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(404);
    // No fix cycle pending (no proposal yet).
    const none = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect((none.json() as { available: boolean }).available).toBe(false);
    // The cap-pause fixture carries a verified changes_requested review:
    // the diff is available; the analysis-only proposal has no operations.
    await toCapPaused(server, jar, runId);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { available: boolean; entries?: unknown[] };
    expect(body.available).toBe(true);
    expect(body.entries).toEqual([]);
    await server.close();
  });
});
