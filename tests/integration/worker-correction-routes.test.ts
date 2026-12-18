/**
 * F5 remediation slice 2 (finding 1, P1) — the worker correction
 * handoff ROUTE wiring (HTTP integration tests).
 *
 * The production HTTP surface: POST /api/v1/runs/:id/worker/correction
 * (the policy-gated worker handoff — "send the full findings and
 * relevant diff to the worker through the permitted provider route")
 * and POST /api/v1/runs/:id/worker/correction/cancel (the recovery
 * path for a stranded handoff). Proves the route WIRING (session +
 * CSRF + idempotency guards, strict body, 404/409 gating, the async
 * claim-then-apply ledger replay) over the production service.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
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
import { providerRoutes } from '../../src/server/routes/provider.js';
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import {
  listProposalOperations,
  listReviews,
  transitionProposal,
} from '../../src/server/proposals/store.js';
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import { WORKER_CORRECTION_SCHEMA_VERSION } from '../../src/server/worker/correction-response.js';
import { getActiveWorkerHandoff } from '../../src/server/worker/correction-handoff.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '3', '-', 'r', 'o', 'u', 't', 'e', 's', '-', 'p', 'a', 's', 's'].join(
  '',
);
const USERNAME = 'owner';

type Jar = Map<string, string>;

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
const liveFakes: LitellmFake[] = [];

// MONOTONIC test clock (the same rationale as the service-level suite:
// strictly increasing timestamps keep proposal ordering deterministic).
let clockMs = Date.parse('2026-12-16T18:00:00.000Z');
const DEPS = {
  now: (): Date => new Date((clockMs += 1000)),
  actor: 'owner',
};

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  settingsSaveCount = 0;
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-worker-handoff-routes-'));
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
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
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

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

async function buildServer(customDependencies = false): Promise<FastifyInstance> {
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
  await server.register(providerRoutes, { db: app });
  // The monotonic test clock is injected so the handoff's proposal
  // submissions carry strictly increasing timestamps (deterministic
  // proposal ordering — the same rationale as the DEPS clock).
  await server.register(runRoutes, {
    db: app,
    ...(customDependencies ? {} : { now: DEPS.now }),
    // The in-memory test database has no persistent private directory —
    // the corrected-content recording isolates the sandbox.
    privateDataDir: join(sandboxRoot, 'route-private'),
    ...(customDependencies
      ? { providerDeps: { fetchImpl: fetch }, probeDeps: { fetchImpl: fetch } }
      : {}),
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

// The settings revision tracker: tests that save settings more than once
// (the patch-bearing handoff test saves for the handoff fake AND the
// review fake) must present the CURRENT revision (the PUT is
// compare-and-swap).
let settingsSaveCount = 0;

async function saveSettings(server: FastifyInstance, jar: Jar, endpoint: string): Promise<void> {
  const res = await server.inject({
    method: 'PUT',
    url: '/api/v1/provider/settings',
    payload: {
      endpoint,
      defaultModel: 'fake-local',
      models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
      roleOverrides: {},
      reviewerAlternatives: [],
      expectedRevision: settingsSaveCount,
    },
    headers: headersWith(jar, {
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      'idempotency-key': randomUUID(),
    }),
  });
  if (res.statusCode !== 200) {
    throw new Error(`test settings save failed: ${res.statusCode} ${res.body}`);
  }
  settingsSaveCount += 1;
}

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

/** A run in `executing` with a VERIFIED changes_requested review (the fix window). */
function seedFixCycleWindow(): { proposalId: string; proposalDigest: string } {
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  run = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const proposal = submitRunProposal(
    app,
    run.id,
    { analysisResult: { summary: 'analysis' } },
    DEPS,
  ).proposal;
  runId = run.id;
  transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
  const invocation = claimReviewerInvocation(
    app,
    {
      runId: run.id,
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
    },
    DEPS,
  );
  transitionProposal(app, proposal.id, { to: 'changes_requested' }, DEPS);
  const reviewing = getRun(app, run.id)!;
  transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: reviewing.stateVersion, reason: 'fix cycle' },
    DEPS,
  );
  return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
}

let runId: number;

/**
 * The PATCH-BEARING fix-cycle window: a real file-operation intent with
 * recorded content identities (the production shape), a patch-carrying
 * proposal, then the VERIFIED changes_requested review + the run back to
 * `executing` (the same production store chain as the analysis-only
 * fixture).
 */
function seedPatchFixCycleWindow(plan: PlanRevisionInput = basePlan()): {
  proposalId: string;
  proposalDigest: string;
} {
  // The registered project root exists (production verifies it at
  // registration; the handoff's workspace guard realpaths it to resolve the
  // corrected operations' base identities).
  mkdirSync(join(sandboxRoot, 'workspace'), { recursive: true });
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  run = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const intent = recordOperationIntent(app, {
    kind: 'file_create',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  const stored = storeProposedContent(app, '// original bytes\nexport const value = 1;\n', {
    privateDataDir: join(sandboxRoot, 'route-private'),
  });
  recordOperationPaths(
    app,
    intent.id,
    [
      {
        relPath: 'src/x.ts',
        beforeIdentity: { kind: 'absent' },
        afterIdentity: {
          kind: 'file',
          digest: stored.digest,
          size: stored.size,
          mode: 0o644,
          executable: false,
        },
      },
    ],
    { privateDataDir: join(sandboxRoot, 'route-private') },
  );
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
  runId = run.id;
  transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
  const invocation = claimReviewerInvocation(
    app,
    {
      runId: run.id,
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
    },
    DEPS,
  );
  transitionProposal(app, proposal.id, { to: 'changes_requested' }, DEPS);
  const reviewing = getRun(app, run.id)!;
  transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: reviewing.stateVersion, reason: 'fix cycle' },
    DEPS,
  );
  return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
}

function correctionResponse(): string {
  return JSON.stringify({
    schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
    analysisResult: { summary: 'corrected', corrections: [] },
  });
}

function postHeaders(jar: Jar, key: string | null): Record<string, string> {
  const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

describe('POST /api/v1/runs/:id/worker/correction — the production wiring', () => {
  it('dispatches the handoff through the worker provider route and submits the fresh revision', async () => {
    await makeAccount();
    const server = await buildServer(true);
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse() });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    const candidate = seedFixCycleWindow();

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      applied: boolean;
      duplicate: boolean;
      resultProposal: { id: string; digest: string };
      run: { state: string };
    };
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.duplicate).toBe(false);
    expect(body.resultProposal.id).not.toBe(candidate.proposalId);
    expect(body.resultProposal.digest).not.toBe(candidate.proposalDigest);
    expect(body.run.state).toBe('reviewing');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('dispatches with the local-only policy requested (the permitted local route)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse() });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    seedFixCycleWindow();

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: { localOnly: true },
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; applied: boolean };
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    // The run detail exposes the (now released) barrier field additively.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as { run: { state: string }; workerHandoff: unknown };
    expect(detailBody.run.state).toBe('reviewing');
    expect(detailBody.workerHandoff).toBeUndefined();
  });

  it('PATCH-BEARING input: the corrected operations submit the corrected immutable revision + a SEPARATE review of its actual corrected diff/digest', async () => {
    // P1-1 (round 1) — the reviewer's required integrated HTTP test: a
    // patch-bearing candidate, a corrected non-empty immutable output,
    // and a separate review of its ACTUAL corrected diff/digest.
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const correctedContent = '// corrected bytes\nexport const value = 42;\n';
    const handoffFake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'corrected', corrections: ['fixed the value'] },
        operations: [{ kind: 'file_create', relPath: 'src/x.ts', content: correctedContent }],
      }),
    });
    liveFakes.push(handoffFake);
    await saveSettings(server, jar, handoffFake.url);
    const candidate = seedPatchFixCycleWindow();

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      applied: boolean;
      resultProposal: { id: string; digest: string };
    };
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.resultProposal.id).not.toBe(candidate.proposalId);
    expect(body.resultProposal.digest).not.toBe(candidate.proposalDigest);

    // The fresh revision carries the CORRECTED immutable content (the
    // content store digest) — a non-empty corrected patch, not a
    // dropped one.
    const freshOperations = listProposalOperations(app, body.resultProposal.id);
    expect(freshOperations.length).toBeGreaterThan(0);
    const correctedRow = freshOperations.find((operation) => operation.relPath === 'src/x.ts');
    expect(correctedRow).toBeDefined();
    expect(JSON.parse(correctedRow?.proposedIdentity ?? 'null')).toMatchObject({
      kind: 'file',
      digest: createHash('sha256').update(correctedContent).digest('hex'),
    });

    // The SEPARATE review of that revision: a new reviewer invocation
    // bound to the CORRECTED proposal (its actual corrected diff/digest)
    // — the existing verified dispatch path (plan F5-2).
    const reviewFake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: 1,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    });
    liveFakes.push(reviewFake);
    await saveSettings(server, jar, reviewFake.url);
    const reviewRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(reviewRes.statusCode).toBe(200);
    const reviewBody = reviewRes.json() as {
      status: string;
      reviewId: string;
      run?: { state: string };
    };
    expect(reviewBody.status).toBe('completed');
    expect(reviewBody.reviewId).toBeDefined();
    expect(reviewBody.run?.state).toBe('awaiting_acceptance');
    const reviews = listReviews(app, body.resultProposal.id);
    expect(reviews.at(-1)?.outcome).toBe('approved');
    expect(reviews.at(-1)?.verified).toBe(true);
  });

  it('P1-1 integrated: a patch-bearing candidate + an approved EXISTING-FILE edit on a path ABSENT from the bound proposal submits a reviewable revision (production base evidence) + a separate successful review', async () => {
    // P1-1 (round 3) — the reviewer's required integrated HTTP coverage: a
    // patch-bearing candidate, an approved existing-file EDIT on a path the
    // bound proposal does NOT carry (UNBOUND), the production base-evidence
    // path (verified handle read + digest + stored base bytes + marker), and
    // a SEPARATE successful review of the corrected revision.
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // The plan approves an edit of src/y.ts — a path the bound patch (src/x.ts)
    // does NOT carry. The existing file src/y.ts is present in the workspace.
    const editYPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/y.ts' }],
        },
      ],
    };
    mkdirSync(join(sandboxRoot, 'workspace', 'src'), { recursive: true });
    const originalY = '// original y\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(sandboxRoot, 'workspace', 'src', 'y.ts'), originalY, 'utf8');

    const correctedContent = '// corrected y\n';
    const handoffFake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'corrected', corrections: ['fixed y'] },
        operations: [{ kind: 'file_edit', relPath: 'src/y.ts', content: correctedContent }],
      }),
    });
    liveFakes.push(handoffFake);
    await saveSettings(server, jar, handoffFake.url);
    const candidate = seedPatchFixCycleWindow(editYPlan);

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      applied: boolean;
      resultProposal: { id: string; digest: string };
    };
    expect(body.status).toBe('completed');
    expect(body.applied).toBe(true);
    expect(body.resultProposal.id).not.toBe(candidate.proposalId);

    // The fresh revision carries the UNBOUND path's PRODUCTION base evidence:
    // the verified handle read + digest of the ORIGINAL bytes + the contentStore
    // marker (the verified review path reads the base FROM the store) + the
    // corrected (after) digest.
    const freshOperations = listProposalOperations(app, body.resultProposal.id);
    const row = freshOperations.find((operation) => operation.relPath === 'src/y.ts');
    expect(row).toBeDefined();
    const base = JSON.parse(row?.baseIdentity ?? 'null') as {
      kind: string;
      digest?: string;
      contentStore?: boolean;
    };
    expect(base.kind).toBe('file');
    expect(base.digest).toBe(createHash('sha256').update(originalY).digest('hex'));
    expect(base.contentStore).toBe(true);
    const after = JSON.parse(row?.proposedIdentity ?? 'null') as { digest: string };
    expect(after.digest).toBe(createHash('sha256').update(correctedContent).digest('hex'));
    // The original workspace bytes are UNCHANGED (the handoff never applies).
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(join(sandboxRoot, 'workspace', 'src', 'y.ts'), 'utf8')).toBe(originalY);

    // The SEPARATE successful review of the corrected revision (the existing
    // verified dispatch path — a new reviewer invocation for each revision).
    const reviewFake = await startLitellmFake({
      responseText: JSON.stringify({
        schemaVersion: 1,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    });
    liveFakes.push(reviewFake);
    await saveSettings(server, jar, reviewFake.url);
    const reviewRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/review`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(reviewRes.statusCode).toBe(200);
    const reviewBody = reviewRes.json() as {
      status: string;
      reviewId: string;
      run?: { state: string };
    };
    expect(reviewBody.status).toBe('completed');
    expect(reviewBody.reviewId).toBeDefined();
    expect(reviewBody.run?.state).toBe('awaiting_acceptance');
    const reviews = listReviews(app, body.resultProposal.id);
    expect(reviews.at(-1)?.outcome).toBe('approved');
    expect(reviews.at(-1)?.verified).toBe(true);
  });

  it('404s an unknown run before anything else', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999999/worker/correction',
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
  });

  it('refuses outside the fix-cycle window (typed 409, no claim)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse() });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    // A run in `executing` with a frozen plan but NO proposal (the
    // normal post-approval state): no fix cycle window.
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    runId = run.id;

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.json())).toContain('fix cycle');
  });

  it('replays the original result for a duplicate key with identical intent', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse() });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    seedFixCycleWindow();
    const key = randomUUID();

    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, key),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { duplicate: boolean; status: string };
    expect(body.duplicate).toBe(true);
    expect(body.status).toBe('completed');
    // The replay did NOT dispatch a second handoff or a second proposal.
    const proposals = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals`,
      headers: headersWith(jar),
    });
    const list = (proposals.json() as { proposals: unknown[] }).proposals;
    expect(list).toHaveLength(2);
  });

  it('enforces the guards: 401 without a session, 403 without CSRF, 400 without a key, 400 on unknown fields', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse() });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    seedFixCycleWindow();

    const noSession = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(noSession.statusCode).toBe(401);

    const noCsrf = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: headersWith(jar, { 'idempotency-key': randomUUID() }),
    });
    expect(noCsrf.statusCode).toBe(403);

    const noKey = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expect(noKey.statusCode).toBe(400);

    const unknownFields = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: { localOnly: true, unexpected: 1 },
      headers: postHeaders(jar, randomUUID()),
    });
    expect(unknownFields.statusCode).toBe(400);
    const malformedBody = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: [],
      headers: postHeaders(jar, randomUUID()),
    });
    expect(malformedBody.statusCode).toBe(400);
  });
});

describe('POST /api/v1/runs/:id/worker/correction/cancel — the recovery path', () => {
  /** Poll until the run's handoff claim is committed (the dispatch is in flight). */
  async function waitForActiveHandoff(): Promise<string> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const active = getActiveWorkerHandoff(app, runId);
      if (active !== undefined) {
        return active.id;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('the handoff claim never became active');
  }

  it('cancels an in-flight handoff (200, terminalized, the late response never applied)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse(), latencyMs: 400 });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    seedFixCycleWindow();

    // The dispatch is in flight (the call is gated by the fake latency).
    const dispatchPromise = server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    const activeId = await waitForActiveHandoff();

    const cancelRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction/cancel`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(cancelRes.statusCode).toBe(200);
    const cancelBody = cancelRes.json() as { handoff: { id: string; status: string } };
    expect(cancelBody.handoff.id).toBe(activeId);
    expect(cancelBody.handoff.status).toBe('cancelled');

    const dispatchRes = await dispatchPromise;
    expect(dispatchRes.statusCode).toBe(200);
    const dispatchBody = dispatchRes.json() as {
      status: string;
      applied: boolean;
      handoff: { status: string };
    };
    // The late response is NEVER applied: the handoff is cancelled and
    // no proposal was submitted; the run is untouched by the handoff
    // cancel (it stays in the fix-cycle window).
    expect(dispatchBody.status).toBe('not-applied');
    expect(dispatchBody.applied).toBe(false);
    expect(dispatchBody.handoff.status).toBe('cancelled');
    const proposalsRes = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals`,
      headers: headersWith(jar),
    });
    expect((proposalsRes.json() as { proposals: unknown[] }).proposals).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('the run-cancel boundary cancels the active handoff atomically (post-commit abort)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const fake = await startLitellmFake({ responseText: correctionResponse(), latencyMs: 400 });
    liveFakes.push(fake);
    await saveSettings(server, jar, fake.url);
    seedFixCycleWindow();

    const dispatchPromise = server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    const activeId = await waitForActiveHandoff();
    const live = getRun(app, runId)!;

    const cancelRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: live.stateVersion, reason: 'operator cancel' },
      headers: postHeaders(jar, randomUUID()),
    });
    expect(cancelRes.statusCode).toBe(200);

    const dispatchRes = await dispatchPromise;
    expect(dispatchRes.statusCode).toBe(200);
    const dispatchBody = dispatchRes.json() as {
      status: string;
      applied: boolean;
      handoff: { id: string; status: string };
    };
    expect(dispatchBody.handoff.id).toBe(activeId);
    expect(dispatchBody.handoff.status).toBe('cancelled');
    expect(dispatchBody.status).toBe('not-applied');
    expect(dispatchBody.applied).toBe(false);
    expect(getRun(app, runId)?.state).toBe('cancelled');
    const proposalsRes = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/proposals`,
      headers: headersWith(jar),
    });
    expect((proposalsRes.json() as { proposals: unknown[] }).proposals).toHaveLength(1);
  });

  it('refuses when the run has no active handoff (typed, nothing recorded)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    seedFixCycleWindow();

    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/worker/correction/cancel`,
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
  });

  it('404s an unknown run', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999999/worker/correction/cancel',
      payload: {},
      headers: postHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(404);
  });
});
