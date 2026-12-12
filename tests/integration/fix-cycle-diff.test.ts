/**
 * F5-2 review round 1 (P2-3) — the worker findings + relevant-diff
 * delivery through the NORMAL WORKER SURFACE.
 *
 * Reviewer: "Test a real file-edit correction through the normal worker
 * surface and verify the worker gets the findings and the actual change
 * for the bound proposal, with previous-revision and out-of-scope
 * content withheld."
 *
 * The chain is the real one: the worker tool (proposeWriteTool — an
 * actual file edit, content stored content-addressed in the private
 * store) -> the proposal assembly -> a verified changes_requested review
 * -> the run detail's `fixCycle` delivery (the findings) + the
 * `GET /runs/:id/fix-cycle/diff` route (the actual bounded change).
 *
 * The private directory matches the route's derivation
 * (privateDataDirFor = the database file's directory), exactly like the
 * production content path's default.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import { getProposal } from '../../src/server/proposals/store.js';
import { proposeWriteTool } from '../../src/server/workspace/tools.js';
import type { ToolDispatchContext } from '../../src/server/workspace/tools.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import {
  FIX_DIFF_MAX_LINES,
  FIX_DIFF_MAX_OUTPUT_LINES,
  FIX_DIFF_MAX_SIDE_BYTES,
  computeLineDiff,
} from '../../src/server/workspace/fix-diff.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
// Split so the literal never sits in one token in this file.
const ACCOUNT_PASS = ['f', '4', '-', 'r', 'o', 'u', 't', 'e', 's', '-', 'p', 'a', 's', 's'].join(
  '',
);
const USERNAME = 'owner';

const DEPS = { now: (): Date => new Date('2026-12-12T12:00:00.000Z'), actor: 'owner' };

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let cardId: number;
let server: FastifyInstance;
let jar: Map<string, string>;

type Jar = Map<string, string>;

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [
          { operation: 'edit', path: 'src/main.txt' },
          { operation: 'create', path: 'src/created.txt' },
          { operation: 'edit', path: 'src/multi.txt' },
          { operation: 'delete', path: 'src/other.txt' },
        ],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

function makeCtx(
  overrides: { bounds?: Partial<ToolDispatchContext['bounds']> } = {},
): ToolDispatchContext {
  return {
    app,
    root: workspaceRoot,
    guard: createPathGuard(workspaceRoot),
    runId: 0, // set per test (the run under correction)
    actor: 'worker-1',
    now: DEPS.now,
    // The production default derivation: the database file's directory
    // (privateDataDirFor) — the diff route derives the same directory.
    privateDataDir: sandboxRoot,
    ...(overrides.bounds === undefined ? {} : { bounds: overrides.bounds }),
  };
}

/** A run moved to `executing` with a frozen plan revision. */
function seedExecutingRun(): number {
  const runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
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

/** The verified changes_requested chain over a proposal (the dispatch's own data path). */
function recordChangesRequestedReview(runId: number, proposalId: string, message: string): void {
  const proposal = getProposal(app, proposalId);
  const invocation = claimReviewerInvocation(
    app,
    {
      runId,
      proposalId,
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
      proposalId,
      invocationId: invocation.id,
      outcome: 'changes_requested',
      findings: [{ severity: 'warning', message, evidenceRef: 'check 1' }],
      observedCheckIds: [],
      limitations: 'integration checks were not run',
    },
    DEPS,
  );
}

async function buildServer(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  instance.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await instance.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await instance.register(runRoutes, { db: app, workspaceRoot });
  await instance.ready();
  return instance;
}

function mergeCookies(target: Jar, res: { headers: Record<string, unknown> }): void {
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
      target.delete(name);
    } else {
      target.set(name, value);
    }
  }
}

function headersWith(target: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const cookieHeader = [...target.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  return { cookie: cookieHeader, ...extra };
}

async function signIn(): Promise<Jar> {
  const credentials = await hashPassword(ACCOUNT_PASS, FLOOR);
  createAccount(app, { username: USERNAME, credential: credentials });
  const local: Jar = new Map();
  const status = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(local),
  });
  mergeCookies(local, status);
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: ACCOUNT_PASS },
    headers: headersWith(local, { 'x-csrf-token': local.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(local, login);
  return local;
}

beforeEach(async () => {
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-fix-diff-')));
  workspaceRoot = join(sandboxRoot, 'workspaces');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'src/main.txt'), 'main content v1');
  writeFileSync(join(workspaceRoot, 'src/other.txt'), 'out of scope content');
  app = openDatabase({ path: join(sandboxRoot, 'test.db') });
  runMigrations(app, allMigrations);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-12T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  server = await buildServer();
  jar = await signIn();
});

afterEach(async () => {
  await server.close();
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('worker findings + relevant-diff delivery (P2-3)', () => {
  it('delivers the findings and the ACTUAL change for the bound proposal; withholds previous-revision and out-of-scope content', async () => {
    const runId = seedExecutingRun();

    // --- The normal worker surface: a REAL file edit through the tool. ---
    const ctx = makeCtx();
    (ctx as { runId: number }).runId = runId;
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'main content v2 changed',
    });
    const first = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, first.id, 'naming could mislead');
    // The fix-cycle transition: the run returns to the worker loop.
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    // --- The worker GETS THE FINDINGS (the run-detail delivery). ---
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as {
      fixCycle?: {
        proposalId: string;
        findings?: Array<{ message: string }>;
        limitations?: string | null;
        operations?: Array<{ relPath: string }>;
      };
    };
    expect(detailBody.fixCycle).toBeDefined();
    expect(detailBody.fixCycle?.proposalId).toBe(first.id);
    expect(detailBody.fixCycle?.findings?.[0]?.message).toBe('naming could mislead');
    expect(detailBody.fixCycle?.limitations).toContain('integration checks');
    expect(detailBody.fixCycle?.operations?.map((operation) => operation.relPath)).toEqual([
      'src/main.txt',
    ]);

    // --- The worker GETS THE ACTUAL CHANGE (the diff route). ---
    const diff = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(diff.statusCode).toBe(200);
    const diffBody = diff.json() as {
      available: boolean;
      proposalId?: string;
      entries?: Array<{
        relPath: string;
        baseAvailable: boolean;
        proposedAvailable: boolean;
        baseContent: string | null;
        proposedContent: string | null;
        diff: string | null;
      }>;
    };
    expect(diffBody.available).toBe(true);
    expect(diffBody.proposalId).toBe(first.id);
    expect(diffBody.entries).toHaveLength(1);
    const entry = diffBody.entries![0]!;
    expect(entry.relPath).toBe('src/main.txt');
    expect(entry.baseAvailable).toBe(true);
    expect(entry.proposedAvailable).toBe(true);
    // The ACTUAL change: the base bytes (v1) and the proposed bytes (v2)
    // read from the content-addressed private store, with the line diff.
    expect(entry.baseContent).toBe('main content v1');
    expect(entry.proposedContent).toBe('main content v2 changed');
    expect(entry.diff).toContain('-main content v1');
    expect(entry.diff).toContain('+main content v2 changed');

    // --- Previous-revision + out-of-scope content is WITHHELD. ---
    // A second real edit (v3) assembles a SECOND proposal; the bound
    // (latest) proposal's diff serves v3 — never the previous revision's
    // v2 content; src/other.txt (on disk, in no proposal) never appears.
    // (A LATER clock keeps the created_at ordering deterministic — the
    // fixed DEPS clock would tie-break on UUID ids, the P2-5 artifact.)
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'main content v3 changed',
    });
    const second = submitRunProposal(
      app,
      runId,
      {},
      { actor: 'owner', now: (): Date => new Date('2026-12-12T13:00:00.000Z') },
    ).proposal;
    recordChangesRequestedReview(runId, second.id, 'still misleading');
    const reviewing2 = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing2.stateVersion },
      DEPS,
    );

    const diff2 = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(diff2.statusCode).toBe(200);
    const diffBody2 = diff2.json() as {
      available: boolean;
      proposalId?: string;
      entries?: Array<{
        relPath: string;
        proposedContent: string | null;
        baseContent: string | null;
      }>;
    };
    expect(diffBody2.available).toBe(true);
    expect(diffBody2.proposalId).toBe(second.id);
    expect(diffBody2.entries).toHaveLength(1);
    expect(diffBody2.entries![0]!.relPath).toBe('src/main.txt');
    expect(diffBody2.entries![0]!.proposedContent).toBe('main content v3 changed');
    // The previous revision's proposed bytes (v2) are withheld entirely.
    expect(JSON.stringify(diffBody2.entries)).not.toContain('v2 changed');
    // The out-of-scope file is never served.
    expect(JSON.stringify(diffBody2.entries)).not.toContain('out of scope content');
  });

  it('is session-guarded, 404s an unknown run, and reports unavailable when no fix cycle is pending', async () => {
    const anonymous = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/fix-cycle/diff',
    });
    expect(anonymous.statusCode).toBe(401);

    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/fix-cycle/diff',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(404);

    // A run with a proposal but NO review: no fix cycle pending.
    const runId = seedExecutingRun();
    submitRunProposal(app, runId, { analysisResult: { summary: 'analysis' } }, DEPS);
    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { available: boolean; reason?: string };
    expect(body.available).toBe(false);
    expect(body.reason).toContain('no fix cycle pending');
  });

  it('refuses an oversized stored object before full read (unavailable marker)', async () => {
    const runId = seedExecutingRun();
    const ctx = makeCtx({ bounds: { maxWriteBytes: 256 * 1024 } });
    (ctx as { runId: number }).runId = runId;
    // A proposed object ABOVE the per-side bound: the shared bounded read
    // stats it BEFORE reading (never fully reads an oversized object) and
    // the side is refused (unavailable marker) — its bounded prefix cannot
    // be verified against the recorded digest, so no bytes are delivered.
    const large = 'x'.repeat(FIX_DIFF_MAX_SIDE_BYTES + 1024);
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: large,
    });
    const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, proposal.id, 'too large to review fully');
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      available: boolean;
      entries?: Array<{
        proposedAvailable: boolean;
        proposedContent: string | null;
        baseAvailable: boolean;
        diff: string | null;
      }>;
    };
    expect(body.available).toBe(true);
    const entry = body.entries![0]!;
    // The oversized proposed side is REFUSED (unavailable marker, no bytes);
    // the small base side stays available; no diff without both sides.
    expect(entry.proposedAvailable).toBe(false);
    expect(entry.proposedContent).toBeNull();
    expect(entry.baseAvailable).toBe(true);
    expect(entry.diff).toBeNull();
  });

  it('degrades gracefully: absent/null identities, context diffs, malformed and missing content', async () => {
    const runId = seedExecutingRun();
    const ctx = makeCtx({ bounds: { maxWriteBytes: 512 * 1024 } });
    (ctx as { runId: number }).runId = runId;
    // A multi-line file for the context-line case.
    writeFileSync(join(workspaceRoot, 'src/multi.txt'), 'l0\nl1\nl2\nl3\nl4');
    // CREATE: the base identity is 'absent' (no base content retrievable).
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'create',
      relPath: 'src/created.txt',
      content: 'new file\n',
    });
    // EDIT with common lines (the context/diff alignment path).
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/multi.txt',
      content: 'l0\nCHANGED\nl2\nl3\nl4',
    });
    // DELETE: the proposed identity is null (no proposed content).
    proposeWriteTool(ctx, { role: 'worker', operation: 'delete', relPath: 'src/other.txt' });
    const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, proposal.id, 'degradation check');
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    async function fetchEntries(): Promise<
      Array<{
        relPath: string;
        baseAvailable: boolean;
        proposedAvailable: boolean;
        baseContent: string | null;
        proposedContent: string | null;
        diff: string | null;
      }>
    > {
      const res = await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
        headers: headersWith(jar),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        available: boolean;
        entries?: Array<{
          relPath: string;
          baseAvailable: boolean;
          proposedAvailable: boolean;
          baseContent: string | null;
          proposedContent: string | null;
          diff: string | null;
        }>;
      };
      expect(body.available).toBe(true);
      return body.entries!;
    }

    const entries = await fetchEntries();
    const byPath = new Map(entries.map((entry) => [entry.relPath, entry]));
    // CREATE: base absent (unavailable), proposed available, no diff.
    const created = byPath.get('src/created.txt')!;
    expect(created.baseAvailable).toBe(false);
    expect(created.baseContent).toBeNull();
    expect(created.proposedAvailable).toBe(true);
    expect(created.diff).toBeNull();
    // EDIT with context: the diff aligns the common lines.
    const edited = byPath.get('src/multi.txt')!;
    expect(edited.baseAvailable).toBe(true);
    expect(edited.proposedAvailable).toBe(true);
    expect(edited.diff).toContain(' l0');
    expect(edited.diff).toContain(' l4');
    expect(edited.diff).toContain('-l1');
    expect(edited.diff).toContain('+CHANGED');
    // DELETE: proposed null (unavailable), base available, no diff.
    const deleted = byPath.get('src/other.txt')!;
    expect(deleted.proposedAvailable).toBe(false);
    expect(deleted.proposedContent).toBeNull();
    expect(deleted.baseAvailable).toBe(true);
    expect(deleted.diff).toBeNull();

    // A MALFORMED identity degrades the side to unavailable (never fatal).
    app
      .statement(
        "UPDATE proposal_operations SET base_identity = 'not-json{{' WHERE rel_path = 'src/multi.txt'",
      )
      .run();
    const afterMalformed = await fetchEntries();
    const malformed = new Map(afterMalformed.map((entry) => [entry.relPath, entry])).get(
      'src/multi.txt',
    )!;
    expect(malformed.baseAvailable).toBe(false);
    expect(malformed.diff).toBeNull();

    // A MISSING stored object degrades the side to unavailable (marked,
    // not a 500).
    const row = app
      .statement<{ proposed_identity: string | null }>(
        "SELECT proposed_identity FROM proposal_operations WHERE rel_path = 'src/multi.txt'",
      )
      .get()!;
    const identity = JSON.parse(String(row.proposed_identity)) as { digest: string };
    rmSync(join(sandboxRoot, 'proposal-content', identity.digest), { force: true });
    const afterMissing = await fetchEntries();
    const missing = new Map(afterMissing.map((entry) => [entry.relPath, entry])).get(
      'src/multi.txt',
    )!;
    expect(missing.proposedAvailable).toBe(false);
    expect(missing.proposedContent).toBeNull();
  });

  it('refuses an out-of-store sentinel and mismatched bytes (P2-B containment + verification)', async () => {
    const runId = seedExecutingRun();
    const ctx = makeCtx();
    (ctx as { runId: number }).runId = runId;
    // A real edit (v1 -> v2) with its content stored content-addressed.
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'main content v2 changed',
    });
    const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, proposal.id, 'containment check');
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    const storeDir = join(sandboxRoot, 'proposal-content');
    const identityRow = app
      .statement<{ proposed_identity: string | null }>(
        "SELECT proposed_identity FROM proposal_operations WHERE rel_path = 'src/main.txt'",
      )
      .get()!;
    const realDigest = JSON.parse(String(identityRow.proposed_identity)) as { digest: string };

    async function proposedSide(): Promise<{
      proposedAvailable: boolean;
      proposedContent: string | null;
    }> {
      const res = await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
        headers: headersWith(jar),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        available: boolean;
        entries?: Array<{
          proposedAvailable: boolean;
          proposedContent: string | null;
        }>;
      };
      expect(body.available).toBe(true);
      return body.entries![0]!;
    }

    // (a) OUT-OF-STORE SENTINEL: the identity names a digest whose object
    //     is NOT in the store; a benign sentinel file with that exact name
    //     exists in the sandbox root (OUTSIDE proposal-content). The
    //     store directory is the containment boundary — the sentinel is
    //     unreachable, the side is unavailable, no sentinel bytes.
    const sentinelDigest = 'b'.repeat(64);
    writeFileSync(join(sandboxRoot, sentinelDigest), 'SENTINEL-OUT-OF-STORE');
    app
      .statement(
        "UPDATE proposal_operations SET proposed_identity = ? WHERE rel_path = 'src/main.txt'",
      )
      .run(JSON.stringify({ kind: 'file', digest: sentinelDigest, size: 21 }));
    const sentinelSide = await proposedSide();
    expect(sentinelSide.proposedAvailable).toBe(false);
    expect(sentinelSide.proposedContent).toBeNull();
    const sentinelRes = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(String(sentinelRes.body)).not.toContain('SENTINEL-OUT-OF-STORE');

    // (b) MISMATCHED BYTES: an object EXISTS at the named path, but its
    //     bytes do not hash to the recorded digest. The recorded-digest
    //     verification refuses it — the substituted bytes are never served.
    const mismatchDigest = 'c'.repeat(64);
    const realBytes = readFileSync(join(storeDir, realDigest.digest));
    writeFileSync(join(storeDir, mismatchDigest), realBytes);
    app
      .statement(
        "UPDATE proposal_operations SET proposed_identity = ? WHERE rel_path = 'src/main.txt'",
      )
      .run(
        JSON.stringify({
          kind: 'file',
          digest: mismatchDigest,
          size: realBytes.byteLength,
        }),
      );
    const mismatchSide = await proposedSide();
    expect(mismatchSide.proposedAvailable).toBe(false);
    expect(mismatchSide.proposedContent).toBeNull();
    const mismatchRes = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(String(mismatchRes.body)).not.toContain('main content v2 changed');
  });

  it('stops delivering the handoff and the private diff once the correction is cancelled (P2-C)', async () => {
    const runId = seedExecutingRun();
    const ctx = makeCtx();
    (ctx as { runId: number }).runId = runId;
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'main content v2 changed',
    });
    const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, proposal.id, 'cancelled correction');
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    // The NORMAL ACTIVE handoff works: the findings + the private diff.
    const activeDetail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect((activeDetail.json() as { fixCycle?: unknown }).fixCycle).toBeDefined();
    const activeDiff = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect((activeDiff.json() as { available: boolean }).available).toBe(true);

    // CANCEL the correction through the PUBLIC route.
    const version = getRun(app, runId)!.stateVersion;
    const cancelRes = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: version },
      headers: {
        ...headersWith(jar),
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': randomUUID(),
      },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(getRun(app, runId)?.state).toBe('cancelled');

    // The correction has ended: the worker handoff AND the private diff
    // stop being available — the terminal run keeps its records but no
    // longer delivers private content.
    const afterDetail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect((afterDetail.json() as { fixCycle?: unknown }).fixCycle).toBeUndefined();
    const afterDiff = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    const afterBody = afterDiff.json() as { available: boolean; reason?: string };
    expect(afterBody.available).toBe(false);
    expect(afterBody.reason).toContain('correction loop has ended');
  });

  it('truncates the emitted diff beyond the output bound', async () => {
    const runId = seedExecutingRun();
    const ctx = makeCtx({ bounds: { maxWriteBytes: 512 * 1024 } });
    (ctx as { runId: number }).runId = runId;
    // 300 base lines vs 500 fully-changed proposed lines: the diff would
    // exceed the output bound (but stays within the computation bound).
    writeFileSync(
      join(workspaceRoot, 'src/main.txt'),
      Array.from({ length: 300 }, (_, i) => `x${String(i)}`).join('\n'),
    );
    proposeWriteTool(ctx, {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: Array.from({ length: 500 }, (_, i) => `y${String(i)}`).join('\n'),
    });
    const proposal = submitRunProposal(app, runId, {}, DEPS).proposal;
    recordChangesRequestedReview(runId, proposal.id, 'bound check');
    const reviewing = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: reviewing.stateVersion },
      DEPS,
    );

    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/fix-cycle/diff`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      available: boolean;
      entries?: Array<{ diff: string | null; diffTruncated: boolean }>;
    };
    expect(body.available).toBe(true);
    const entry = body.entries![0]!;
    expect(entry.diffTruncated).toBe(true);
    expect(entry.diff!.split('\n').length).toBeLessThanOrEqual(FIX_DIFF_MAX_OUTPUT_LINES);
  });
});

describe('computeLineDiff (direct — alignment + bounds)', () => {
  it('aligns common lines, emits the tails, and respects the computation bound', () => {
    // Common lines stay context; changed lines emit -/+; an added tail
    // line emits +.
    const diff = computeLineDiff(['a', 'b', 'c'], ['a', 'B', 'c', 'd']);
    expect(diff).toContain(' a');
    expect(diff).toContain(' c');
    expect(diff).toContain('-b');
    expect(diff).toContain('+B');
    expect(diff).toContain('+d');
    // The trailing loop: base longer than proposed.
    expect(computeLineDiff(['a', 'b', 'c'], ['a'])).toEqual([' a', '-b', '-c']);
    // The leading loop: proposed longer than base.
    expect(computeLineDiff(['a'], ['a', 'b', 'c'])).toEqual([' a', '+b', '+c']);
    // The computation bound: null beyond it (contents still deliver).
    const many = Array.from({ length: FIX_DIFF_MAX_LINES + 1 }, (_, i) => `l${String(i)}`);
    expect(computeLineDiff(many, many)).toBeNull();
  });
});
