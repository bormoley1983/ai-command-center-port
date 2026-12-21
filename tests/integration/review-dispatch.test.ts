/**
 * F5-1 verified review dispatch (slices F5-1c/1d/1e) — integration
 * tests against the REAL role-call transport and a loopback fake
 * provider.
 *
 * Covers (plan F5-1 acceptance tests; ADR 0007; reviewer JOB_DONE
 * conditions G1/G2/G5/G6/G7):
 * - service-owned dispatch per candidate (explicit proposal binding);
 * - policy-allowed + capability-verified route (the EXISTING probe role
 *   gate retained as-is: BOTH tool-calling AND structured-output per
 *   alias; denial recorded + fail closed);
 * - outcome-aware completion (approved -> awaiting_acceptance;
 *   changes_requested -> fix cycle or cap pause; rejected -> pause);
 * - malformed output / provider errors recorded as invocation failures,
 *   never findings; the run stays usable (safe re-review path);
 * - single active invocation; cancellation during a call; a late
 *   response NEVER revives a cancelled invocation and never advances a
 *   run that left `reviewing`;
 * - restart: dispatched invocations survive; nothing replays;
 * - events: dispatched/completed/failed/cancelled + review.recorded +
 *   proposal.assembled + check.recorded, unique identities, causation
 *   links, atomic state+event writes;
 * - auth/CSRF/idempotency are route-level (command-routes tests).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { listProposals, recordCheck } from '../../src/server/proposals/store.js';
import {
  listOperationPaths,
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import { proposeWriteTool, type ToolDispatchContext } from '../../src/server/workspace/tools.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import { listReviews } from '../../src/server/proposals/store.js';
import { readEvents } from '../../src/server/board/events.js';
import {
  LITELLM_KEY_ENV_NAME,
  loadProviderSettings,
  saveProviderSettings,
} from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import {
  abandonUncertainReviewerReview,
  cancelActiveReviewerReview,
  dispatchReviewerReview,
  type ReviewDispatchInput,
} from '../../src/server/review/dispatch.js';
import {
  claimReviewerInvocation,
  failReviewerInvocation,
  getActiveReviewerInvocation,
  getReviewerInvocation,
  listReviewerInvocations,
  markUncertainReviewerInvocation,
  requestReviewerCancellation,
  type ReviewerInvocationRecord,
} from '../../src/server/review/invocations.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

function reviewerResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'approved',
    findings: [],
    observedCheckIds: [],
    ...overrides,
  });
}

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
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

async function makeFake(
  responseText: string,
  options: { missingCapabilities?: boolean; latencyMs?: number; models?: string[] } = {},
): Promise<LitellmFake> {
  const fake = await startLitellmFake({ responseText, ...options });
  liveFakes.push(fake);
  return fake;
}

function saveLocalSettings(endpoint: string, classification: 'local' | 'cloud' = 'local'): void {
  saveProviderSettings(
    app,
    {
      endpoint,
      defaultModel: 'fake-local',
      models: [
        {
          alias: 'fake-local',
          classification,
          operatorConfirmedLocal: classification === 'local',
        },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    0,
    DEPS,
  );
}

/** A run moved to `reviewing` with an assembled analysis-only proposal. */
function seedReviewingRun(): {
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
} {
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
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    planRevisionId: revision.id,
  };
}

function expectStatus(
  fn: () => unknown | Promise<unknown>,
  statusCode: number,
  part?: string,
): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => expect.unreachable('expected a throw'))
    .catch((error: unknown) => {
      expect((error as WorkspaceError).statusCode).toBe(statusCode);
      if (part !== undefined) {
        expect((error as Error).message).toContain(part);
      }
    });
}

/** The private data directory used by the content fixtures in this suite. */
function privateDir(): string {
  return join(sandboxRoot, 'private-data');
}

/**
 * The REVIEWER role-call payloads captured by the fake (the probe's
 * capability requests never carry the reviewer system prompt, so they
 * are excluded — a nonempty list proves proposal data was transmitted).
 */
function reviewerCallBodies(fake: LitellmFake): string[] {
  return fake
    .requests()
    .filter((request) => request.url.includes('/chat/completions'))
    .map((request) => {
      const body = request.body as { messages?: Array<{ role: string; content: string }> };
      const messages = JSON.stringify(body.messages ?? []);
      return messages.includes('READ-ONLY reviewer') ? messages : undefined;
    })
    .filter((entry): entry is string => entry !== undefined);
}

/** Bounded wait for the run's dispatched invocation to land. */
async function waitForClaim(targetRunId: number): Promise<ReviewerInvocationRecord> {
  let active = getActiveReviewerInvocation(app, targetRunId);
  for (let attempt = 0; attempt < 100 && active === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    active = getActiveReviewerInvocation(app, targetRunId);
  }
  expect(active).toBeDefined();
  return active!;
}

/**
 * A fetch gate: the test controls EXACTLY when the wrapped call proceeds
 * (or fails), making mid-flight races deterministic.
 */
function gatedFetch(passThrough: typeof fetch): {
  fetchImpl: typeof fetch;
  entered: Promise<void>;
  release: (outcome?: { error?: Error; validResponse?: boolean }) => void;
} {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let markReleased!: (outcome: { error?: Error; validResponse?: boolean }) => void;
  const released = new Promise<{ error?: Error; validResponse?: boolean }>((resolve) => {
    markReleased = resolve;
  });
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    markEntered();
    const outcome = await released;
    if (outcome.error !== undefined) {
      throw outcome.error;
    }
    if (outcome.validResponse === true) {
      // Round 3 (P1): deliver a VALID response despite a local abort (the
      // caller signal is stripped) — the remote SETTLED and the response is
      // observed: the independent support the cancellation barrier requires
      // before it may terminalize.
      return passThrough(input, { ...init, signal: undefined });
    }
    return passThrough(input, init);
  }) as typeof fetch;
  return { fetchImpl, entered, release: (outcome) => markReleased(outcome ?? {}) };
}

/** A probe fetch stub routing capability responses by the request's model alias. */
function perAliasProbeFetch(
  models: string[],
  capabilityFor: (model: string) => 'supported' | 'rejected',
): typeof fetch {
  return (async (input: unknown, init?: unknown): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
        status: 200,
      });
    }
    const raw = (init as { body?: string } | undefined)?.body;
    const parsed = (raw === undefined ? {} : JSON.parse(raw)) as Record<string, unknown>;
    const wantsJson =
      (parsed.response_format as { type?: string } | undefined)?.type === 'json_object';
    if (capabilityFor(String(parsed.model)) === 'rejected') {
      return new Response(
        JSON.stringify({
          error: { message: 'this model does not support tool calling or JSON mode' },
        }),
        { status: 400 },
      );
    }
    const content = wantsJson ? '{"ok":true}' : 'ok';
    const wantsTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content,
              // Tool-calling requests get a real tool call.
              ...(wantsTools
                ? {
                    tool_calls: [
                      {
                        id: 'call-1',
                        type: 'function',
                        function: { name: 'probe_tool', arguments: '{}' },
                      },
                    ],
                  }
                : {}),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
}

interface PatchPathFixture {
  relPath: string;
  beforeIdentity?: unknown;
  /** The intended after identity object (omitted -> no proposed identity). */
  afterIdentity?: unknown;
  /** Content stored content-addressed in the private content store. */
  content?: string | Buffer;
}

/**
 * A run in `reviewing` carrying a PATCH proposal assembled from the given
 * path fixtures (create/edit paths store their content in the private
 * content store so the dispatch can deliver digest-verified bytes).
 */
function seedPatchProposal(paths: PatchPathFixture[]): {
  proposalId: string;
  proposalDigest: string;
} {
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  // The intent is recorded against the FROZEN revision while the run is in
  // planning (the existing patch-proposal fixture convention) — assembly
  // collects intents authorized by THIS proposal's revision.
  const intent = recordOperationIntent(app, {
    kind: 'file_create',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  const pathRows = paths.map((fixture) => {
    let afterIdentity = fixture.afterIdentity;
    if (fixture.content !== undefined) {
      const stored = storeProposedContent(app, fixture.content, { privateDataDir: privateDir() });
      afterIdentity = {
        kind: 'file',
        digest: stored.digest,
        size: stored.size,
        mode: 0o644,
        executable: false,
        ...(typeof afterIdentity === 'object' && afterIdentity !== null
          ? (afterIdentity as Record<string, unknown>)
          : {}),
      };
    }
    return {
      relPath: fixture.relPath,
      // Production shape (round 3, P2): proposeWriteTool records a base
      // identity for EVERY path row (create/move-destination -> the
      // recorded-absent evidence). An omitted fixture base defaults to
      // that shape — incomplete identity combinations fail closed, and
      // explicit NULL-base cases seed the column directly via SQL.
      beforeIdentity:
        fixture.beforeIdentity === undefined ? { kind: 'absent' } : fixture.beforeIdentity,
      ...(afterIdentity === undefined ? {} : { afterIdentity }),
    };
  });
  recordOperationPaths(app, intent.id, pathRows);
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
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
  runId = run.id;
  return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
}

/** Parse an invocation's persisted probe-evidence snapshot. */
function evidenceOf(invocation: ReviewerInvocationRecord): Record<string, unknown> {
  expect(invocation.probeEvidence).toBeTruthy();
  return JSON.parse(invocation.probeEvidence!) as Record<string, unknown>;
}

/** Seed a proposal_operation identity column directly (corrupt-record fixtures). */
function seedOperationIdentity(
  proposalId: string,
  relPath: string,
  column: 'base_identity' | 'proposed_identity',
  value: string | null,
): void {
  app
    .statement(
      `UPDATE proposal_operations SET ${column} = ? WHERE proposal_id = ? AND rel_path = ?`,
    )
    .run(value, proposalId, relPath);
}

/** sha256 hex of a utf8 string. */
function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * A REAL workspace fixture for the propose-write -> assemble -> dispatch
 * chain (F5-1 review round 2, P1-A): the base snapshot is recorded at
 * intent time by proposeWriteTool itself.
 */
function seedWorkspaceFixture(): {
  root: string;
  write: (relPath: string, content: string) => void;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acc-review-ws-')));
  mkdirSync(join(root, 'src'), { recursive: true });
  return {
    root,
    write: (relPath: string, content: string): void => {
      writeFileSync(join(root, relPath), content);
    },
  };
}

/** The worker tool-dispatch context bound to a workspace fixture. */
function toolCtx(ws: { root: string }): ToolDispatchContext {
  return {
    app,
    root: ws.root,
    guard: createPathGuard(ws.root),
    runId,
    actor: 'worker-1',
    now: DEPS.now,
    privateDataDir: privateDir(),
  };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-review-dispatch-')));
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

describe('dispatchReviewerReview — the verified happy paths', () => {
  it('approved: completes the invocation, records a LINKED review, advances to awaiting_acceptance, emits the event chain', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('awaiting_acceptance');
    // The invocation binds the EXACT candidate proposal (G6).
    expect(result.invocation.proposalId).toBe(candidate.proposalId);
    expect(result.invocation.proposalDigest).toBe(candidate.proposalDigest);
    expect(result.invocation.routeAlias).toBe('fake-local');
    expect(result.invocation.operatorConfirmedLocal).toBe(true);
    expect(result.invocation.result).toContain('"approved"');
    // The review is recorded WITH the service-owned link (G8).
    const reviews = listReviews(app, candidate.proposalId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.verified).toBe(true);
    expect(reviews[0]!.verifiedInvocationId).toBe(result.invocation.id);
    expect(reviews[0]!.outcome).toBe('approved');
    // No active invocation remains.
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    // The event chain: dispatched -> completed, with review.recorded and
    // the run transition; unique identities + causation links (G7).
    const events = readEvents(app, { runId }).events;
    const types = events.map((event) => event.type);
    expect(types).toContain('review.invocation.dispatched');
    expect(types).toContain('review.invocation.completed');
    expect(types).toContain('review.recorded');
    expect(types).toContain('run.transitioned');
    const dispatched = events.find((event) => event.type === 'review.invocation.dispatched')!;
    const completed = events.find((event) => event.type === 'review.invocation.completed')!;
    expect(dispatched.eventId).not.toBe(completed.eventId);
    expect(completed.causationId).toBe(dispatched.eventId);
    expect(dispatched.runId).toBe(runId);
    // The fake really received a reviewer-role JSON-mode call — the LAST
    // completion is the reviewer call (the probe's capability requests
    // come first).
    const completions = fake
      .requests()
      .filter((request) => request.url.includes('/chat/completions'));
    const completion = completions[completions.length - 1];
    expect(completion).toBeDefined();
    const body = completion!.body as { messages?: Array<{ role: string; content: string }> };
    expect(JSON.stringify(body.messages)).toContain('reviewer');
  });

  it('changes_requested below the cap: the fix cycle returns the run to executing', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'changes_requested' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('executing');
    expect(getRun(app, runId)?.state).toBe('executing');
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('changes_requested');
    expect(listReviews(app, candidate.proposalId)[0]!.verified).toBe(true);
  });

  it('changes_requested at the cap: the run PAUSES (existing edge, resume state recorded)', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'changes_requested' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();
    // Fixture: consume the run-level cycle budget directly (the cap
    // arithmetic itself is covered by the F4 store tests).
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(candidate.proposalId);

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('paused');
    expect(result.run?.resumeState).toBe('awaiting_plan_approval');
    const events = readEvents(app, { runId }).events;
    expect(events.map((event) => event.type)).toContain('run.transitioned');
  });

  it('rejected: the proposal is rejected and the run PAUSES — never acceptance', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'rejected' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('paused');
    expect(result.run?.resumeState).toBe('awaiting_plan_approval');
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('rejected');
    expect(listReviews(app, candidate.proposalId)[0]!.outcome).toBe('rejected');
  });
});

describe('dispatchReviewerReview — fail-closed gates (G5)', () => {
  it('records a capability denial when the probe role gate is not permitted (missing capabilities)', async () => {
    const fake = await makeFake(reviewerResponse(), { missingCapabilities: true });
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('capability_denied');
    expect(result.invocation.failureReason).toBeTruthy();
    // The run stays usable: no state change, no review, re-dispatch possible.
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
    const events = readEvents(app, { runId }).events;
    const failed = events.find((event) => event.type === 'review.invocation.failed');
    expect(failed).toBeDefined();
    expect((failed!.payload as { code: string }).code).toBe('capability_denied');
    // A fresh dispatch after the denial is allowed (safe re-review path).
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.invocation.id).not.toBe(result.invocation.id);
  });

  it('records a provider failure when the endpoint is unreachable (no capability claim is invented)', async () => {
    saveLocalSettings('http://127.0.0.1:1');
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    // Round-1 P2-5 (request 4243d52a): an unreachable endpoint fails the
    // REACHABILITY probe check — the transient infrastructure outage the
    // reviewer retry window exists for (D3: connection/timeout) -> the
    // retryable `probe_error` (never a permanent `provider_error` a retry
    // must not chase, never an invented capability claim).
    expect(result.invocation.failureCode).toBe('probe_error');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listReviews(app, listProposals(app, { runId })[0]!.id)).toHaveLength(0);
  });

  it('records invalid output as a provider error — never a finding', async () => {
    const fake = await makeFake('this is not JSON at all');
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_output');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
  });

  it('refuses an unknown-field response (strict contract) as invalid output', async () => {
    const fake = await makeFake(reviewerResponse({ executeCommand: 'rm -rf /' }));
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_output');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('refuses observed check ids that do not belong to the proposal (G1 evidence ownership)', async () => {
    const fake = await makeFake(reviewerResponse({ observedCheckIds: [999999] }));
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_evidence');
    expect(listReviews(app, listProposals(app, { runId })[0]!.id)).toHaveLength(0);
  });

  it('refuses a local-only request on a non-local route BEFORE claiming (no invocation record)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url, 'cloud');
    seedReviewingRun();

    await expectStatus(() => dispatchReviewerReview(app, runId, { localOnly: true }, DEPS), 403);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('refuses dispatch when the provider is not configured (no invocation record)', async () => {
    seedReviewingRun();
    await expect(dispatchReviewerReview(app, runId, {}, DEPS)).rejects.toThrow(
      /provider|settings|configured/i,
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });
});

describe('dispatchReviewerReview — mid-call races and transport failures', () => {
  it('accepts an explicit local-only dispatch on an operator-confirmed local route', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, { localOnly: true }, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('awaiting_acceptance');
    expect(result.invocation.routeClassification).toBe('local');
    expect(result.invocation.operatorConfirmedLocal).toBe(true);
  });

  it('records DURABLE UNCERTAINTY when the role call transport fails after the probe passed (round 3, P1)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // The probe uses the real transport (passes); the role call's
    // transport fails WITHOUT an observed response — a local settlement is
    // never remote confirmation: the invocation is recorded UNCERTAIN
    // (non-terminal), never a finding, and the barrier holds until a
    // documented recovery decision.
    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        providerDeps: {
          fetchImpl: async () => {
            throw new Error('transport down mid-call');
          },
        },
      },
    );

    expect(result.status).toBe('not-applied');
    expect(result.applied).toBe(false);
    expect(result.failureCode).toBe('provider_settlement_uncertain');
    expect(result.invocation.status).toBe('uncertain');
    expect(result.invocation.failureReason).toContain('transport down');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
    // Automatic redispatch is BLOCKED while the outcome is uncertain; the
    // documented recovery decision terminalizes and releases the barrier.
    await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
    const abandoned = abandonUncertainReviewerReview(
      app,
      runId,
      {
        reason: 'transport failure: operator accepted the remote uncertainty',
        invocationId: result.invocation.id,
      },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
  });

  it('a run that leaves reviewing during the call is never advanced (stale completion)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    let active = getActiveReviewerInvocation(app, runId);
    for (let attempt = 0; attempt < 50 && active === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      active = getActiveReviewerInvocation(app, runId);
    }
    expect(active).toBeDefined();
    // The run leaves `reviewing` mid-call (an operator pause).
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );

    const result = await dispatchPromise;

    expect(result.status).toBe('failed');
    expect(result.applied).toBe(false);
    expect(result.invocation.status).toBe('failed');
    expect(result.failureCode).toBe('stale');
    // The run stays paused; no review; no advance.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
  });

  it('an invocation replaced during the call is not applied (replaced_during_call)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    let active = getActiveReviewerInvocation(app, runId);
    for (let attempt = 0; attempt < 50 && active === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      active = getActiveReviewerInvocation(app, runId);
    }
    expect(active).toBeDefined();
    // Fail the in-flight invocation, then claim a replacement — the
    // in-flight finalize must see a DIFFERENT active invocation and apply
    // nothing (a cancelled invocation reports 'cancelled_during_call'
    // instead; the cancelled path is covered by the cancellation suite).
    failReviewerInvocation(
      app,
      active!.id,
      { code: 'operator_fail', reason: 'stuck invocation' },
      DEPS,
    );
    const proposal = listProposals(app, { runId })[0]!;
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
        serviceInstance: 'replacement',
      },
      DEPS,
    );

    const result = await dispatchPromise;

    expect(result.applied).toBe(false);
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('replaced_during_call');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    // The replacement invocation is untouched (still active).
    expect(getActiveReviewerInvocation(app, runId)?.serviceInstance).toBe('replacement');
  });
});

describe('dispatchReviewerReview — context bounds and module-level guards', () => {
  it('dispatches a proposal recorded WITHOUT an analysis result (null analysisResult context)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    // A patch proposal (file operations, NO analysisResult) — the only
    // shape assembleProposal allows without an analysis result. The path
    // row carries the COMPLETE recorded identities (the production shape —
    // round 3, P2: incomplete identity combinations fail closed).
    const intent = recordOperationIntent(app, {
      kind: 'file_create',
      runId: run.id,
      projectId,
      planRevisionId: revision.id,
    });
    const stored = storeProposedContent(app, 'export const feature = 1;\n', {
      privateDataDir: privateDir(),
    });
    recordOperationPaths(app, intent.id, [
      {
        relPath: 'src/feature.ts',
        beforeIdentity: { kind: 'absent' },
        afterIdentity: {
          kind: 'file',
          digest: stored.digest,
          size: stored.size,
          mode: 0o644,
          executable: false,
        },
      },
    ]);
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
    const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
    runId = run.id;
    expect(listProposals(app, { runId })[0]!.analysisResult).toBeNull();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    expect(result.run?.state).toBe('awaiting_acceptance');
    expect(proposal.proposalDigest).toBe(listProposals(app, { runId })[0]!.proposalDigest);
  });

  it('refuses a reviewing run that carries no proposal (400, no invocation)', async () => {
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
    run = transitionRun(
      app,
      run.id,
      { to: 'reviewing', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    runId = run.id;

    await expect(dispatchReviewerReview(app, runId, {}, DEPS)).rejects.toThrow(/no proposal/i);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('records a non-Error transport throw as DURABLE UNCERTAINTY (String coercion)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        providerDeps: {
          fetchImpl: (() => {
            throw 'bare string failure';
          }) as unknown as typeof fetch,
        },
      },
    );

    // Round 3 (P1): the transport settled locally WITHOUT an observed
    // response — durable uncertainty; the non-Error throw is coerced into
    // the recorded reason (String coercion, never a crash).
    expect(result.status).toBe('not-applied');
    expect(result.invocation.status).toBe('uncertain');
    expect(result.failureCode).toBe('provider_settlement_uncertain');
    expect(result.invocation.failureReason).toContain('bare string failure');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('records a full response with findings, limitations and suggested corrections', async () => {
    const response = reviewerResponse({
      findings: [{ severity: 'warning', message: 'naming', evidenceRef: 'see recorded check' }],
      limitations: 'could not run integration checks',
      suggestedCorrections: 'rename the helper',
    });
    const fake = await makeFake(response);
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    const review = listReviews(app, candidate.proposalId)[0]!;
    expect(JSON.parse(review.findings)).toHaveLength(1);
    expect(JSON.parse(review.limitations!)).toBe('could not run integration checks');
    expect(JSON.parse(review.suggestedCorrections!)).toBe('rename the helper');
    expect(review.verified).toBe(true);
  });

  it('cancelActiveReviewerReview 404s an unknown run (module-level guard)', () => {
    expectStatus(() => cancelActiveReviewerReview(app, 999999, DEPS), 404);
  });
});

describe('dispatchReviewerReview — state gates + single active (G2)', () => {
  it('returns 404 when an abandonment decision targets a run that no longer exists', async () => {
    await expectStatus(
      () =>
        abandonUncertainReviewerReview(
          app,
          1,
          { reason: 'Operator acknowledged the uncertain outcome', invocationId: 'stale-id' },
          DEPS,
        ),
      404,
    );
    expect(readEvents(app, { runId: 1 }).events).toEqual([]);
  });

  it('refuses a run that is not reviewing (typed 400, no invocation)', async () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    await expect(dispatchReviewerReview(app, run.id, {}, DEPS)).rejects.toThrow();
    expect(listReviewerInvocations(app, { runId: run.id })).toHaveLength(0);
  });

  it('refuses a second dispatch while an invocation is active (typed 409)', async () => {
    const fake = await makeFake(reviewerResponse({ latency: 'x' }), { latencyMs: 5 });
    saveLocalSettings(fake.url);
    seedReviewingRun();
    // Pre-claim an invocation directly (simulating an in-flight dispatch).
    const candidate = listProposals(app, { runId })[0]!;
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.id,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'other',
      },
      DEPS,
    );

    await expectStatus(
      () => dispatchReviewerReview(app, runId, {}, DEPS),
      409,
      'active reviewer invocation',
    );
  });

  it('an unknown run 404s before anything else', async () => {
    await expectStatus(() => dispatchReviewerReview(app, 999999, {}, DEPS), 404);
  });
});

describe('cancellation — late responses never advance state (G2)', () => {
  it('cancels the active invocation mid-call; the late completion is not applied', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // The ROLE call is gated (the probe uses the real transport): the
    // cancellation deterministically lands DURING the role call.
    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    // Round 3 (P1): the cancellation REQUEST is recorded ('cancelling' —
    // non-terminal); the in-flight request is aborted, but the local abort
    // is NOT remote confirmation.
    const cancelled = cancelActiveReviewerReview(app, runId, DEPS);
    expect(cancelled.status).toBe('cancelling');

    // A VALID late completion arrives after the cancellation (the caller
    // signal is stripped — the response is OBSERVED: independent support
    // that the remote settled).
    gate.release({ validResponse: true });

    const result = await dispatchPromise;
    // The late completion is recorded as NOT applied; the invocation
    // terminalizes 'cancelled' (the response WAS observed); it is never
    // revived; no review; the run does not advance.
    expect(result.applied).toBe(false);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
    const events = readEvents(app, { runId }).events;
    expect(events.map((event) => event.type)).toContain('review.invocation.cancelling');
    expect(events.map((event) => event.type)).toContain('review.invocation.cancelled');
    expect(events.map((event) => event.type)).not.toContain('review.recorded');
  });

  it('cancel reports a typed conflict when no invocation is active', () => {
    seedReviewingRun();
    expect(() => cancelActiveReviewerReview(app, runId, DEPS)).toThrow();
  });
});

describe('restart — conservative handling (plan F5-1 restart rule)', () => {
  it('a dispatched invocation survives a restart; nothing replays; cancel recovers', async () => {
    const dbPath = join(sandboxRoot, 'restart.sqlite');
    const first = openDatabase({ path: dbPath });
    try {
      runMigrations(first, allMigrations);
      // The fresh database gets its OWN project + card rows (the
      // beforeEach ids belong to the in-memory database). The endpoint is
      // never called in this test — no dispatch happens.
      saveProviderSettings(
        first,
        {
          endpoint: 'http://127.0.0.1:9',
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        0,
        DEPS,
      );
      const projId = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
      );
      const localCardId = Number(
        first
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(projId).lastInsertRowid,
      );
      // Seed a run + claim an invocation directly (simulating a crash
      // mid-dispatch: the process dies while the invocation is active).
      let run = createRun(first, { cardId: localCardId, projectId: projId, goal: 'feature' }, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(first, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(first, run.id, revision.revision, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        first,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const proposal = submitRunProposal(
        first,
        run.id,
        { analysisResult: { summary: 'x' } },
        DEPS,
      ).proposal;
      claimReviewerInvocation(
        first,
        {
          runId: run.id,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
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
    } finally {
      first.close();
    }

    // RESTART: reopen — the invocation is still dispatched (uncertain).
    app = openDatabase({ path: dbPath });
    const reopenedRun = getRun(app, 1)!;
    const active = getActiveReviewerInvocation(app, reopenedRun.id);
    expect(active).toBeDefined();
    expect(active!.status).toBe('dispatched');
    // No replay happened: no review, no state change.
    expect(getRun(app, reopenedRun.id)?.state).toBe('reviewing');
    const proposals = listProposals(app, { runId: reopenedRun.id });
    expect(listReviews(app, proposals[0]!.id)).toHaveLength(0);
    // Round 3 (P1): the operator's cancel RECORDS the request ('cancelling'
    // — non-terminal; the remote outcome is unconfirmed — a process-local
    // lookup is never proof of external termination). The documented,
    // explicitly authorized recovery decision terminalizes; then a fresh
    // dispatch is possible.
    const cancelled = cancelActiveReviewerReview(app, reopenedRun.id, DEPS);
    expect(cancelled.status).toBe('cancelling');
    expect(listReviews(app, proposals[0]!.id)).toHaveLength(0);
    expect(getActiveReviewerInvocation(app, reopenedRun.id)).toBeUndefined();
    const abandoned = abandonUncertainReviewerReview(
      app,
      reopenedRun.id,
      {
        reason: 'restart orphan: operator accepted the remote uncertainty',
        invocationId: cancelled.id,
      },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(listReviews(app, proposals[0]!.id)).toHaveLength(0);
    expect(getActiveReviewerInvocation(app, reopenedRun.id)).toBeUndefined();
  });
});

describe('events — proposal.assembled + check.recorded at creation (G7)', () => {
  it('submitRunProposal emits proposal.assembled with a bounded payload', () => {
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
      { analysisResult: { summary: 'x' } },
      DEPS,
    ).proposal;

    const event = readEvents(app, { runId: run.id }).events.find(
      (row) => row.type === 'proposal.assembled',
    );
    expect(event).toBeDefined();
    const payload = event!.payload as Record<string, unknown>;
    expect(payload.proposalId).toBe(proposal.id);
    expect(payload.runId).toBe(run.id);
    expect(payload.proposalDigest).toBe(proposal.proposalDigest);
    expect(payload.operationCount).toBe(0);
    expect(payload.analysisOnly).toBe(true);
    // The event does NOT embed unbounded proposal content.
    expect(JSON.stringify(payload).length).toBeLessThan(2000);
  });

  it('recordCheck emits check.recorded; assembleProposal alone stays silent', () => {
    seedReviewingRun();
    const proposal = listProposals(app, { runId })[0]!;
    const check = recordCheck(
      app,
      { proposalId: proposal.id, checkKind: 'test', observedStatus: 'passed', source: 'fixture' },
      DEPS,
    );
    const event = readEvents(app, { runId }).events.find((row) => row.type === 'check.recorded');
    expect(event).toBeDefined();
    const payload = event!.payload as Record<string, unknown>;
    expect(payload.checkId).toBe(check.id);
    expect(payload.proposalId).toBe(proposal.id);
    expect(payload.runId).toBe(runId);
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 1 remediation (REVIEW_FAILED, request 811705e9).
// P1-1: the reviewer role call must receive the digest-verified proposed
// content (not only file identities); P1-2: every async boundary rechecks
// the active claim + run state before proposal data is transmitted; P1-3:
// settings/policy are revalidated immediately before transmission and
// before applying a result; P2-4: the persisted capability evidence is the
// reviewer ALIAS's own probe results; P2-5: a stale candidate can never
// advance the run.
// ---------------------------------------------------------------------------

describe('P1-1 — digest-verified proposal content reaches the reviewer', () => {
  it('delivers the actual proposed content (create) and BOTH sides for a change (base + proposed)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const created = 'export const feature = 1;\n';
    const oldBase = 'export const existing = 1;\n';
    const edited = 'export const existing = 2;\n';
    const baseStored = storeProposedContent(app, oldBase, { privateDataDir: privateDir() });
    const candidate = seedPatchProposal([
      { relPath: 'src/new.ts', content: created },
      {
        relPath: 'src/existing.ts',
        beforeIdentity: {
          kind: 'file',
          size: baseStored.size,
          mode: 0o644,
          executable: false,
          digest: baseStored.digest,
        },
        content: edited,
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
        serviceInstance: 'test-instance',
      },
    );

    expect(result.status).toBe('completed');
    const bodies = reviewerCallBodies(fake);
    expect(bodies).toHaveLength(1);
    const messages = JSON.parse(bodies[0]!) as Array<{ role: string; content: string }>;
    const context = JSON.parse(messages[messages.length - 1]!.content) as {
      proposalContentNote?: string;
      operations: Array<{
        relPath: string;
        changeKind: string;
        proposedContent?: string;
        proposedContentDigest?: string;
        proposedContentSize?: number;
        baseContent?: string;
        baseContentDigest?: string;
      }>;
    };
    expect(context.proposalContentNote).toBeTruthy();
    expect(context.operations).toHaveLength(2);
    const createEntry = context.operations.find((entry) => entry.relPath === 'src/new.ts')!;
    expect(createEntry.changeKind).toBe('create');
    expect(createEntry.proposedContent).toBe(created);
    expect(createEntry.proposedContentDigest).toBe(sha256Hex(created));
    expect(createEntry.proposedContentSize).toBe(Buffer.byteLength(created, 'utf8'));
    const changeEntry = context.operations.find((entry) => entry.relPath === 'src/existing.ts')!;
    expect(changeEntry.changeKind).toBe('change');
    expect(changeEntry.proposedContent).toBe(edited);
    expect(changeEntry.proposedContentDigest).toBe(sha256Hex(edited));
    // F5-1 review round 2 (P1-A): the reviewer also receives the BASE
    // side — the exact recorded before-bytes, digest-verified.
    expect(changeEntry.baseContent).toBe(oldBase);
    expect(changeEntry.baseContentDigest).toBe(baseStored.digest);
    expect(listReviews(app, candidate.proposalId)[0]!.verified).toBe(true);
  });

  it('fails closed when the stored content object is missing (proposal_content_unavailable)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedPatchProposal([
      {
        relPath: 'src/gone.ts',
        afterIdentity: {
          kind: 'file',
          digest: createHash('sha256').update('x').digest('hex'),
          size: 1,
        },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_unavailable');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on tampered content bytes (proposal_content_tampered)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const stored = storeProposedContent(app, 'original bytes', { privateDataDir: privateDir() });
    // Overwrite the content-addressed object with DIFFERENT bytes under
    // the same name — the digest no longer matches the stored content.
    writeFileSync(stored.path, 'tampered bytes!!');
    seedPatchProposal([
      {
        relPath: 'src/tampered.ts',
        afterIdentity: { kind: 'file', digest: stored.digest, size: stored.size },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on content that is not valid UTF-8 (proposal_content_tampered)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80]);
    const stored = storeProposedContent(app, binary, { privateDataDir: privateDir() });
    seedPatchProposal([
      {
        relPath: 'src/binary.ts',
        afterIdentity: { kind: 'file', digest: stored.digest, size: stored.size },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('UTF-8');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed when the content exceeds the delivery bound (proposal_content_too_large)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const oversized = 'x'.repeat(192 * 1024 + 1024);
    seedPatchProposal([{ relPath: 'src/big.ts', content: oversized }]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_too_large');
    expect(result.invocation.failureReason).toContain('src/big.ts');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed when the private data directory is unavailable for file identities', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedPatchProposal([
      {
        relPath: 'src/no-dir.ts',
        afterIdentity: {
          kind: 'file',
          digest: createHash('sha256').update('x').digest('hex'),
          size: 1,
        },
      },
    ]);

    // NO privateDataDir dep + the in-memory database -> the content store
    // fails closed; the dispatch records the failure instead of sending.
    const result = await dispatchReviewerReview(app, runId, {}, { ...DEPS });

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_unavailable');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('delivers move rows with the verified unchanged content and move-source context', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // Round 2 (P1-A): a move is not self-evident from identities alone —
    // the unchanged content is stored at intent time (the source bytes)
    // and delivered, digest-verified, so the reviewer inspects it.
    const moved = 'const payload = "moved content";\n';
    const stored = storeProposedContent(app, moved, { privateDataDir: privateDir() });
    const candidate = seedPatchProposal([
      {
        relPath: 'src/a.ts',
        beforeIdentity: {
          kind: 'file',
          size: stored.size,
          mode: 0o644,
          executable: false,
          digest: stored.digest,
        },
        afterIdentity: { kind: 'absent' },
      },
      {
        relPath: 'src/b.ts',
        beforeIdentity: { kind: 'absent', moveTo: 'src/a.ts' },
        afterIdentity: {
          kind: 'file',
          digest: stored.digest,
          size: stored.size,
          mode: 0o644,
          executable: false,
          moveTo: 'src/a.ts',
        },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('completed');
    const bodies = reviewerCallBodies(fake);
    expect(bodies).toHaveLength(1);
    const messages = JSON.parse(bodies[0]!) as Array<{ role: string; content: string }>;
    const context = JSON.parse(messages[messages.length - 1]!.content) as {
      operations: Array<{
        relPath: string;
        changeKind: string;
        proposedContent?: string;
        baseContent?: string;
      }>;
    };
    const source = context.operations.find((entry) => entry.relPath === 'src/a.ts')!;
    const destination = context.operations.find((entry) => entry.relPath === 'src/b.ts')!;
    expect(source.changeKind).toBe('move-source');
    expect(source.baseContent).toBe(moved);
    expect(destination.changeKind).toBe('move');
    expect(destination.proposedContent).toBe(moved);
    expect(listReviews(app, candidate.proposalId)[0]!.verified).toBe(true);
  });

  it('fails closed on an operation row with no recorded proposed identity (round 3, P2): no role call, no verified review', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // A legacy/incomplete record: the proposed identity column is NULL.
    // The round-2 'unspecified' delivery is GONE — an incomplete identity
    // combination fails closed: the reviewer is never called and no review
    // is recorded (the actual change cannot be verified).
    const candidate = seedPatchProposal([{ relPath: 'src/no-identity.ts' }]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('proposed identity is not recorded');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });
});

describe('P1-2 — boundary rechecks: cancellation during probe/transport never sends', () => {
  it('cancel during the capability probe: the proposal is never sent; the index frees for redispatch', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    // Round 3 (P1): the cancellation REQUEST is recorded ('cancelling' —
    // non-terminal); the flow terminalizes it at its post-probe recheck
    // (PRE-transmission: nothing was sent).
    const cancelled = cancelActiveReviewerReview(app, runId, DEPS);
    expect(cancelled.status).toBe('cancelling');

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
    // The proposal data was NEVER transmitted (the probe finished after
    // the cancellation; the pre-send recheck stopped the flow).
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    // The single-active index is released: a fresh claim succeeds.
    const proposal = listProposals(app, { runId })[0]!;
    const reclaimed = claimReviewerInvocation(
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
        settingsRevision: 1,
        serviceInstance: 'redispatch',
      },
      DEPS,
    );
    expect(reclaimed.status).toBe('dispatched');
  });

  it('cancellation during a FAILING probe: clean cancellation, no terminal-transition conflict', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, probeDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    cancelActiveReviewerReview(app, runId, DEPS);
    gate.release({ error: new Error('probe transport failed after cancellation') });

    // The OLD code recorded a failure on the already-terminal invocation
    // (a conflict). The fix rechecks the claim first: not-applied, and the
    // invocation STAYS cancelled (never revived, never rewritten).
    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('provider transport error after cancellation: not-applied, the invocation is UNCERTAIN (barrier held until a recovery decision)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    const inFlight = getActiveReviewerInvocation(app, runId)!;
    cancelActiveReviewerReview(app, runId, DEPS);
    // The transport FAILS (no response observed) — round 3 (P1): a local
    // settlement is never remote confirmation.
    gate.release({ error: new Error('late provider transport failure') });

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('cancelled_during_call');
    // The invocation is UNCERTAIN (NON-terminal): the barrier HOLDS — the
    // remote provider may still be processing the request it received.
    expect(getReviewerInvocation(app, inFlight.id).status).toBe('uncertain');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    // Automatic redispatch is BLOCKED while the outcome is uncertain.
    await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
    // The documented, explicitly authorized recovery decision terminalizes
    // the invocation and releases the barrier.
    const abandoned = abandonUncertainReviewerReview(
      app,
      runId,
      {
        reason: 'operator accepted the remote uncertainty; re-review is safe',
        invocationId: inFlight.id,
      },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(abandoned.failureReason).toContain('operator accepted');
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
    expect(retry.run?.state).toBe('awaiting_acceptance');
  });

  it('run leaves reviewing during the probe: the invocation fails as stale WITHOUT sending', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('stale');
    expect(result.applied).toBe(false);
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('paused');
  });

  it('concurrent redispatch after cancel-during-probe: the old flow never sends; the barrier holds until it settles', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    const oldInvocation = await waitForClaim(runId);
    // Round 3 (P1): the cancel RECORDS the request ('cancelling' —
    // non-terminal). The old flow is still in its probe (PRE-transmission);
    // it will settle the invocation terminal at its post-probe recheck.
    cancelActiveReviewerReview(app, runId, DEPS);
    // A replacement dispatch is REFUSED while the old invocation's outcome
    // is unresolved (the barrier holds — no overlapping flows).
    const proposal = listProposals(app, { runId })[0]!;
    await expectStatus(
      () =>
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
            settingsRevision: 1,
            serviceInstance: 'replacement',
          },
          DEPS,
        ),
      409,
      'unresolved',
    );

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    // The old invocation settled TERMINAL 'cancelled' at its post-probe
    // recheck (PRE-transmission — nothing was sent); that lapse (not the
    // replacement) is the cause: cancelled_during_call.
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(
      listReviewerInvocations(app, { runId }).find((row) => row.id === oldInvocation.id)?.status,
    ).toBe('cancelled');
    // The barrier released: the replacement claim now succeeds.
    const replacement = claimReviewerInvocation(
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
        settingsRevision: 1,
        serviceInstance: 'replacement',
      },
      DEPS,
    );
    expect(replacement.status).toBe('dispatched');
    expect(replacement.id).not.toBe(oldInvocation.id);
  });
});

describe('P1-3 — settings/policy revalidation across async boundaries', () => {
  it('settings revision change during the probe: fail closed before sending (settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    // The operator changes the settings WHILE the probe is in flight
    // (revision 1 -> 2).
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: ['fake-local'],
      },
      1,
      DEPS,
    );

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });

  it('local-only confirmation revoked during the probe (hand-edited settings, same revision): policy_revoked', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, { localOnly: true }, DEPS);
    await waitForClaim(runId);
    // Hand-edited drift: the SAME revision, but the alias is no longer
    // operator-confirmed local.
    app
      .statement('UPDATE provider_settings SET models_json = ? WHERE id = 1')
      .run(
        JSON.stringify([
          { alias: 'fake-local', classification: 'cloud', operatorConfirmedLocal: false },
        ]),
      );

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('policy_revoked');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('settings drift during the role call: finalize revalidates before applying (settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: ['fake-local'],
      },
      1,
      DEPS,
    );
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(result.applied).toBe(false);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });
});

describe('P2-5 — a stale candidate can never advance the run', () => {
  it('a new candidate assembled during the in-flight call blocks the stale completion (stale_candidate)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const first = seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    // While the first invocation is in flight, the run cycles back to
    // `reviewing` with a NEW candidate proposal (pause -> resume -> a new
    // worker proposal). The original invocation is never cancelled, so it
    // stays dispatched and its finalize must recheck the CURRENT candidate.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'executing',
      },
      DEPS,
    );
    const resumed = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: resumed.stateVersion },
      DEPS,
    );
    // A LATER clock keeps created_at ordering deterministic (the suite's
    // fixed DEPS clock would tie-break on UUID ids — a test artifact;
    // dispatch and finalize share the same query order in production).
    const second = submitRunProposal(
      app,
      runId,
      { analysisResult: { summary: 'second' } },
      { actor: 'owner', now: (): Date => new Date('2026-12-07T13:00:00.000Z') },
    ).proposal;
    expect(getRun(app, runId)?.state).toBe('reviewing');
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('stale_candidate');
    expect(result.applied).toBe(false);
    // Round-3 P2 (slice 7): the observed response CONSUMED usage — the
    // stale refusal still persists the validated verdict (the fake's
    // default 'reported' usage: 10/5/15 tokens).
    expect(
      app
        .statement(
          'SELECT status, prompt_tokens, completion_tokens, total_tokens FROM invocation_usage WHERE invocation_id = ?',
        )
        .get(result.invocation.id),
    ).toMatchObject({
      status: 'recorded',
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });
    // The run stays reviewing; the OLD candidate got no verified review
    // and the run did NOT advance to awaiting_acceptance.
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listReviews(app, first.proposalId)).toHaveLength(0);
    expect(listReviews(app, second.id)).toHaveLength(0);
    const events = readEvents(app, { runId }).events;
    const failed = events.find((event) => event.type === 'review.invocation.failed');
    expect(failed).toBeDefined();
    expect((failed!.payload as { code: string }).code).toBe('stale_candidate');
  });

  it('an UNCHANGED candidate still completes (distinguishes stale from unchanged)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    // No new candidate: the in-flight invocation completes normally.
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    expect(result.run?.state).toBe('awaiting_acceptance');
  });
});

describe('P2-4 — persisted capability evidence is the reviewer ALIAS evidence', () => {
  function saveOverrideSettings(endpoint: string): void {
    saveProviderSettings(
      app,
      {
        endpoint,
        defaultModel: 'fake-local',
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'fake-reviewer', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: { reviewer: 'fake-reviewer' },
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
  }

  it('records the reviewer alias capability evidence on a DENIAL (not the default headline)', async () => {
    // The probe is stubbed (per-alias); no endpoint is ever called — the
    // denial happens before any transmission.
    saveOverrideSettings('http://127.0.0.1:1');
    seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        // The DEFAULT model is capable; the reviewer OVERRIDE is not.
        probeDeps: {
          fetchImpl: perAliasProbeFetch(['fake-local', 'fake-reviewer'], (model) =>
            model === 'fake-reviewer' ? 'rejected' : 'supported',
          ),
        },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('capability_denied');
    const evidence = evidenceOf(result.invocation) as {
      roleAlias: string;
      aliasAvailable: boolean;
      permitted: boolean;
      capabilityEvidence: { toolCalling: { status: string }; structuredOutput: { status: string } };
      defaultModelChecks: Array<{ id: string; status: string }>;
    };
    expect(evidence.roleAlias).toBe('fake-reviewer');
    expect(evidence.aliasAvailable).toBe(true);
    expect(evidence.permitted).toBe(false);
    // The evidence is the REVIEWER ALIAS's own results — not the default
    // model's headline (which says supported here).
    expect(evidence.capabilityEvidence.toolCalling.status).toBe('unsupported');
    expect(evidence.capabilityEvidence.structuredOutput.status).toBe('unsupported');
    const headlineTool = evidence.defaultModelChecks.find((check) => check.id === 'tool-calling');
    expect(headlineTool?.status).toBe('supported');
  });

  it('persists the alias evidence when the override is permitted over a failing default', async () => {
    const fake = await makeFake(reviewerResponse());
    saveOverrideSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        // The DEFAULT model fails; the reviewer override is capable — the
        // reviewer role is permitted and the evidence proves it from the
        // OVERRIDE's own probe.
        probeDeps: {
          fetchImpl: perAliasProbeFetch(['fake-local', 'fake-reviewer'], (model) =>
            model === 'fake-local' ? 'rejected' : 'supported',
          ),
        },
      },
    );

    expect(result.status).toBe('completed');
    const evidence = evidenceOf(result.invocation) as {
      roleAlias: string;
      permitted: boolean;
      capabilityEvidence: { toolCalling: { status: string }; structuredOutput: { status: string } };
      defaultModelChecks: Array<{ id: string; status: string }>;
    };
    expect(evidence.roleAlias).toBe('fake-reviewer');
    expect(evidence.permitted).toBe(true);
    expect(evidence.capabilityEvidence.toolCalling.status).toBe('supported');
    expect(evidence.capabilityEvidence.structuredOutput.status).toBe('supported');
    const headlineTool = evidence.defaultModelChecks.find((check) => check.id === 'tool-calling');
    expect(headlineTool?.status).toBe('unsupported');
    // The role call really went to the endpoint and the review is verified.
    expect(reviewerCallBodies(fake)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Coverage completeness for the remediation paths (same findings — the
// fail-closed edges a reviewer must see proven): corrupt identity records,
// digest/size/kind validation, pure deletions, recorded checks, probe
// throws, post-probe cancellation, settings removal/route drift.
// ---------------------------------------------------------------------------

describe('P1-1 edge cases — corrupt identities, validation edges, recorded checks', () => {
  it('fails closed on a corrupt recorded proposed identity (not JSON)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts', content: 'hello' }]);
    seedOperationIdentity(candidate.proposalId, 'src/x.ts', 'proposed_identity', 'not-json{');

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('not a JSON object');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on a corrupt recorded base identity (not an object)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([
      {
        relPath: 'src/x.ts',
        beforeIdentity: { kind: 'file', size: 10, mode: 0o644, executable: false },
        content: 'hello',
      },
    ]);
    seedOperationIdentity(candidate.proposalId, 'src/x.ts', 'base_identity', '[1,2]');

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('base identity is not a JSON object');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on an unrecognized proposed identity kind', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts', content: 'hello' }]);
    seedOperationIdentity(
      candidate.proposalId,
      'src/x.ts',
      'proposed_identity',
      JSON.stringify({ kind: 'symlink', target: 'elsewhere' }),
    );

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('unrecognized proposed identity kind');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on a file identity without a valid content digest', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts', content: 'hello' }]);
    seedOperationIdentity(
      candidate.proposalId,
      'src/x.ts',
      'proposed_identity',
      JSON.stringify({ kind: 'file', size: 5 }),
    );

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('no valid sha256 content digest');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed when the stored size does not match the recorded identity size', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const stored = storeProposedContent(app, 'hello', { privateDataDir: privateDir() });
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts' }]);
    seedOperationIdentity(
      candidate.proposalId,
      'src/x.ts',
      'proposed_identity',
      JSON.stringify({ kind: 'file', digest: stored.digest, size: stored.size + 100 }),
    );

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('does not match the recorded identity size');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('delivers a pure deletion WITH the removed content (base snapshot)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // Round 2 (P1-A): a deletion's actual change IS the removed content —
    // the base snapshot recorded at intent time must be delivered.
    const removed = 'SENSITIVE_RECORDS = ["secret-1", "secret-2"];\n';
    const baseStored = storeProposedContent(app, removed, { privateDataDir: privateDir() });
    const candidate = seedPatchProposal([
      {
        relPath: 'src/gone.ts',
        beforeIdentity: {
          kind: 'file',
          size: baseStored.size,
          mode: 0o644,
          executable: false,
          digest: baseStored.digest,
        },
        afterIdentity: { kind: 'absent' },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('completed');
    const bodies = reviewerCallBodies(fake);
    expect(bodies).toHaveLength(1);
    const messages = JSON.parse(bodies[0]!) as Array<{ role: string; content: string }>;
    const context = JSON.parse(messages[messages.length - 1]!.content) as {
      operations: Array<{
        relPath: string;
        changeKind: string;
        proposedContent?: string;
        baseContent?: string;
        baseContentDigest?: string;
      }>;
    };
    expect(context.operations[0]!.changeKind).toBe('delete');
    expect(context.operations[0]!.baseContent).toBe(removed);
    expect(context.operations[0]!.baseContentDigest).toBe(baseStored.digest);
    expect(context.operations[0]!.proposedContent).toBeUndefined();
    expect(listReviews(app, candidate.proposalId)[0]!.verified).toBe(true);
  });

  it('delivers recorded checks into the reviewer context (evidence linked by ID)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts', content: 'hello' }]);
    recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'test',
        observedStatus: 'passed',
        observedDetail: { command: 'npm run test', exitCode: 0 },
        source: 'fixture',
      },
      DEPS,
    );
    recordCheck(
      app,
      {
        proposalId: candidate.proposalId,
        checkKind: 'lint',
        observedStatus: 'passed',
        source: 'fixture',
      },
      DEPS,
    );

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('completed');
    const bodies = reviewerCallBodies(fake);
    expect(bodies).toHaveLength(1);
    const messages = JSON.parse(bodies[0]!) as Array<{ role: string; content: string }>;
    const context = JSON.parse(messages[messages.length - 1]!.content) as {
      recordedChecks: Array<{
        id: number;
        checkKind: string;
        observedStatus: string;
        observedDetail: unknown;
        source: string;
      }>;
    };
    expect(context.recordedChecks).toHaveLength(2);
    const withDetail = context.recordedChecks.find((check) => check.checkKind === 'test')!;
    const withoutDetail = context.recordedChecks.find((check) => check.checkKind === 'lint')!;
    expect(withDetail.observedDetail).toEqual({ command: 'npm run test', exitCode: 0 });
    expect(withoutDetail.observedDetail).toBeNull();
  });
});

describe('P1-2/P1-3 edge cases — probe throws, post-probe cancellation, settings drift', () => {
  it('a throwing probe clock records a probe_error failure (no capability claim invented)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        probeDeps: {
          now: (): Date => {
            throw new Error('clock failure');
          },
        },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('probe_error');
    expect(result.invocation.failureReason).toContain('clock failure');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('a probe failure during a cancelled invocation is not-applied (no terminal conflict)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        probeDeps: {
          fetchImpl: gate.fetchImpl,
          now: (): Date => {
            throw new Error('clock failure');
          },
        },
      },
    );
    await gate.entered;
    cancelActiveReviewerReview(app, runId, DEPS);
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
  });

  it('cancellation during the ROLE call (after the probe): the late success is not applied', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    cancelActiveReviewerReview(app, runId, DEPS);
    // A VALID late response arrives after the cancellation (the caller
    // signal is stripped — the response is OBSERVED: independent support
    // that the remote settled). The finalize must see the lapsed claim and
    // apply nothing; the invocation terminalizes 'cancelled'.
    gate.release({ validResponse: true });

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.applied).toBe(false);
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });

  it('a run that leaves reviewing during the ROLE call: finalize records stale (no advance)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: live.stateVersion,
        reason: 'operator pause',
        resumeState: 'awaiting_plan_approval',
      },
      DEPS,
    );
    // A VALID late response arrives after the run left `reviewing`.
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('stale');
    expect(result.applied).toBe(false);
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });

  it('settings removed during the invocation: fail closed before sending (settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    app.statement('DELETE FROM provider_settings').run();

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(result.invocation.failureReason).toContain('removed');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('reviewer route changed at the same revision (hand-edited): fail closed (settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    // A second configured alias so the hand-edited override resolves.
    app.statement('UPDATE provider_settings SET models_json = ? WHERE id = 1').run(
      JSON.stringify([
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-other', classification: 'local', operatorConfirmedLocal: true },
      ]),
    );
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    // Hand-edited drift: the SAME revision, but the reviewer override now
    // resolves to a DIFFERENT alias than the claimed route.
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ reviewer: 'fake-other' }));

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(result.invocation.failureReason).toContain('route changed');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('reviewer route no longer resolves (hand-edited): fail closed (settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 600 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    await waitForClaim(runId);
    // Hand-edited drift: the override points at an alias that is no
    // longer configured — route resolution must fail closed.
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ reviewer: 'ghost' }));

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(result.invocation.failureReason).toContain('no longer resolves');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('local-only policy revoked during the ROLE call: finalize refuses to apply (policy_revoked)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      { localOnly: true },
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    // Hand-edited drift at the SAME revision: the alias loses its local
    // confirmation while the role call is in flight.
    app
      .statement('UPDATE provider_settings SET models_json = ? WHERE id = 1')
      .run(
        JSON.stringify([
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: false },
        ]),
      );
    gate.release();

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.failureCode).toBe('policy_revoked');
    expect(result.applied).toBe(false);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 2 (REVIEW_FAILED, request 0075b427): P1-A — the review
// must see the ACTUAL change (base + proposed) for edits/deletes/moves,
// fail-closed when the base evidence cannot be obtained or verified; P1-B —
// a durable single-flight cancellation barrier: cancel during an in-flight
// role call holds the single-active slot until the external call settles,
// including restart recovery.
// ---------------------------------------------------------------------------

describe('P1-A round 2 — full change context via the real propose-write chain', () => {
  it('records the BASE snapshot at intent time and delivers BOTH sides to the reviewer', async () => {
    const ws = seedWorkspaceFixture();
    const oldContent = 'const SECRET_BASELINE = "old sensitive value";\n';
    const newContent =
      'const SECRET_BASELINE = "new sensitive value"; // safeguard removed on purpose\n';
    ws.write('src/app.ts', oldContent);
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);

    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    const revision = savePlanRevision(
      app,
      {
        runId: run.id,
        plan: {
          goal: 'feature',
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/app.ts' }],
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
        },
      },
      DEPS,
    );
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

    // The worker proposes the edit: proposeWriteTool records the base
    // snapshot content-addressed at intent time (round 2, P1-A).
    const proposed = proposeWriteTool(toolCtx(ws), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/app.ts',
      content: newContent,
    });
    const paths = listOperationPaths(app, proposed.operation.id);
    const baseDigest = sha256Hex(oldContent);
    const baseIdentity = JSON.parse(paths[0]!.beforeIdentity ?? '{}') as { digest?: string };
    expect(baseIdentity.digest).toBe(baseDigest);
    const baseObject = join(privateDir(), 'proposal-content', baseDigest);
    expect(readFileSync(baseObject, 'utf8')).toBe(oldContent);

    const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
    expect(getRun(app, run.id)?.state).toBe('reviewing');

    const result = await dispatchReviewerReview(
      app,
      run.id,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
        serviceInstance: 'test-instance',
      },
    );

    expect(result.status).toBe('completed');
    const bodies = reviewerCallBodies(fake);
    expect(bodies).toHaveLength(1);
    const messages = JSON.parse(bodies[0]!) as Array<{ role: string; content: string }>;
    const context = JSON.parse(messages[messages.length - 1]!.content) as {
      operations: Array<{
        relPath: string;
        changeKind: string;
        baseContent?: string;
        baseContentDigest?: string;
        proposedContent?: string;
        proposedContentDigest?: string;
      }>;
    };
    expect(context.operations).toHaveLength(1);
    const entry = context.operations[0]!;
    expect(entry.relPath).toBe('src/app.ts');
    expect(entry.changeKind).toBe('change');
    // The reviewer sees the ACTUAL change: both sides, digest-verified,
    // distinct sensitive content.
    expect(entry.baseContent).toBe(oldContent);
    expect(entry.baseContentDigest).toBe(baseDigest);
    expect(entry.proposedContent).toBe(newContent);
    expect(entry.proposedContentDigest).toBe(sha256Hex(newContent));
    expect(listReviews(app, proposal.id)[0]!.verified).toBe(true);
  });

  it('fails closed when the base snapshot is missing (pre-round-2 proposal) — proposal_content_unavailable', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // A proposal recorded BEFORE the base-snapshot requirement: the base
    // identity carries a digest, but no base object was ever stored.
    seedPatchProposal([
      {
        relPath: 'src/x.ts',
        beforeIdentity: {
          kind: 'file',
          size: 11,
          mode: 0o644,
          executable: false,
          digest: sha256Hex('never stored'),
        },
        content: 'new content',
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_unavailable');
    expect(result.invocation.failureReason).toContain('src/x.ts');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on tampered base bytes — proposal_content_tampered', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const stored = storeProposedContent(app, 'ORIGINAL BASE', { privateDataDir: privateDir() });
    // Same length, different bytes — the digest no longer matches.
    writeFileSync(stored.path, 'TAMPERED BASE ');
    seedPatchProposal([
      {
        relPath: 'src/x.ts',
        beforeIdentity: {
          kind: 'file',
          size: stored.size,
          mode: 0o644,
          executable: false,
          digest: stored.digest,
        },
        content: 'new content',
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('fails closed on a base identity without a verifiable digest — proposal_content_tampered', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // A base above the write bound carries NO digest (size proxies
    // identity) — the base cannot be verified, so the review fails closed
    // rather than issuing a verified approval without base evidence.
    seedPatchProposal([
      {
        relPath: 'src/x.ts',
        beforeIdentity: { kind: 'file', size: 9_999_999, mode: 0o644, executable: false },
        content: 'new content',
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('digest');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on an unrecognized base identity kind — proposal_content_tampered', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedPatchProposal([{ relPath: 'src/x.ts', content: 'new content' }]);
    seedOperationIdentity(
      listProposals(app, { runId })[0]!.id,
      'src/x.ts',
      'base_identity',
      JSON.stringify({ kind: 'symlink', digest: sha256Hex('x') }),
    );

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('unrecognized base identity kind');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on a move destination without a valid digest — proposal_content_tampered', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // The source row carries a verifiable base; the DESTINATION row's
    // identity lacks a digest — the moved content cannot be verified, so
    // the review fails closed.
    const sourceBase = storeProposedContent(app, 'moved content', { privateDataDir: privateDir() });
    seedPatchProposal([
      {
        relPath: 'src/a.ts',
        beforeIdentity: {
          kind: 'file',
          size: sourceBase.size,
          mode: 0o644,
          executable: false,
          digest: sourceBase.digest,
        },
        afterIdentity: { kind: 'absent' },
      },
      {
        relPath: 'src/b.ts',
        beforeIdentity: { kind: 'absent', moveTo: 'src/a.ts' },
        afterIdentity: {
          kind: 'file',
          size: 5,
          mode: 0o644,
          executable: false,
          moveTo: 'src/a.ts',
        },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain(
      'move destination identity carries no valid sha256 content digest',
    );
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed on a deletion row without a recorded base identity — proposal_content_tampered', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // No base_identity recorded (the column is NULL — the recording
    // contract allows it only for the no-base case): the removed content
    // cannot be inspected — fail closed rather than deliver a verified
    // approval of an un-inspectable deletion.
    seedPatchProposal([
      {
        relPath: 'src/gone.ts',
        afterIdentity: { kind: 'absent' },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain(
      'deletion row records no verifiable base file identity',
    );
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails closed when the total change content exceeds the delivery bound — proposal_content_too_large', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // Each object is within the per-object bound, but the TOTAL change
    // (base + proposed) exceeds the delivery bound — the reviewer is never
    // sent unbounded content.
    const base = 'B'.repeat(120 * 1024);
    const proposed = 'P'.repeat(120 * 1024);
    const baseStored = storeProposedContent(app, base, { privateDataDir: privateDir() });
    seedPatchProposal([
      {
        relPath: 'src/big.ts',
        beforeIdentity: {
          kind: 'file',
          size: baseStored.size,
          mode: 0o644,
          executable: false,
          digest: baseStored.digest,
        },
        content: proposed,
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_too_large');
    expect(result.invocation.failureReason).toContain('delivery bound');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('fails closed when a move pair (base + moved content) exceeds the delivery bound — proposal_content_too_large', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // A move's source row charges the base AND the destination row charges
    // the unchanged content — the same bytes twice against the total
    // bound: a large move fails closed instead of delivering unbounded
    // content.
    const moved = 'M'.repeat(120 * 1024);
    const stored = storeProposedContent(app, moved, { privateDataDir: privateDir() });
    seedPatchProposal([
      {
        relPath: 'src/a.ts',
        beforeIdentity: {
          kind: 'file',
          size: stored.size,
          mode: 0o644,
          executable: false,
          digest: stored.digest,
        },
        afterIdentity: { kind: 'absent' },
      },
      {
        relPath: 'src/b.ts',
        beforeIdentity: { kind: 'absent', moveTo: 'src/a.ts' },
        afterIdentity: {
          kind: 'file',
          digest: stored.digest,
          size: stored.size,
          mode: 0o644,
          executable: false,
          moveTo: 'src/a.ts',
        },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_too_large');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });
});

describe('P1-B round 2 — durable single-flight cancellation barrier', () => {
  it('cancel during an in-flight ROLE call holds the slot until the call settles; redispatch refused, then succeeds', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    const inFlight = getActiveReviewerInvocation(app, runId)!;

    // Cancel WHILE the provider call is outstanding: the invocation moves
    // to 'cancelling' (NON-terminal) and the single-active slot is HELD.
    const cancelled = cancelActiveReviewerReview(app, runId, DEPS);
    expect(cancelled.status).toBe('cancelling');
    expect(getReviewerInvocation(app, inFlight.id).status).toBe('cancelling');

    // An immediate redispatch is REFUSED while the previous external call
    // may still be active (the durable single-flight barrier).
    await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);

    // A VALID late response arrives after the cancellation (the caller
    // signal is stripped — the response is OBSERVED: independent support
    // that the remote settled).
    gate.release({ validResponse: true });
    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.applied).toBe(false);
    expect(result.failureCode).toBe('cancelled_during_call');
    // The invocation settled TERMINAL (cancelled) — the barrier released.
    expect(getReviewerInvocation(app, inFlight.id).status).toBe('cancelled');
    const events = readEvents(app, { runId }).events.map((event) => event.type);
    expect(events).toContain('review.invocation.cancelling');
    expect(events).toContain('review.invocation.cancelled');
    // A fresh dispatch now succeeds (the slot is free again).
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
    expect(retry.run?.state).toBe('awaiting_acceptance');
  });

  it('a late provider TRANSPORT error after cancel records UNCERTAINTY (barrier held; recovery decision required)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    const inFlight = getActiveReviewerInvocation(app, runId)!;
    cancelActiveReviewerReview(app, runId, DEPS);
    // The transport fails WITHOUT a response — round 3 (P1): the local
    // settlement (abort) is NOT remote confirmation.
    gate.release({ error: new Error('provider transport failed after cancellation') });

    const result = await dispatchPromise;
    expect(result.status).not.toBe('completed');
    expect(result.applied).toBe(false);
    // UNCERTAIN (NON-terminal): the single-active barrier HOLDS — no
    // second external call may start while the first outcome is uncertain.
    expect(getReviewerInvocation(app, inFlight.id).status).toBe('uncertain');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    const events = readEvents(app, { runId }).events.map((event) => event.type);
    expect(events).toContain('review.invocation.cancelling');
    expect(events).toContain('review.invocation.uncertain');
    // The documented recovery decision terminalizes and releases.
    const abandoned = abandonUncertainReviewerReview(
      app,
      runId,
      { reason: 'round-3 barrier test: uncertainty accepted', invocationId: inFlight.id },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(readEvents(app, { runId }).events.map((event) => event.type)).toContain(
      'review.invocation.abandoned',
    );
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
  });

  it('a second cancel while a cancellation is settling conflicts (no double cancellation)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    cancelActiveReviewerReview(app, runId, DEPS);
    // The cancellation is already settling — a second cancel conflicts.
    await expectStatus(() => cancelActiveReviewerReview(app, runId, DEPS), 409);
    // Settle the in-flight call so the test leaves no pending promise.
    gate.release();
    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
  });

  it('a cancelling invocation survives restart; the barrier blocks claims; only the documented recovery decision releases it', async () => {
    const dbPath = join(sandboxRoot, 'cancelling-restart.sqlite');
    const first = openDatabase({ path: dbPath });
    let invocationId = '';
    try {
      runMigrations(first, allMigrations);
      saveProviderSettings(
        first,
        {
          endpoint: 'http://127.0.0.1:9',
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        0,
        DEPS,
      );
      const projId = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
      );
      const localCardId = Number(
        first
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(projId).lastInsertRowid,
      );
      let run = createRun(first, { cardId: localCardId, projectId: projId, goal: 'feature' }, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(first, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(first, run.id, revision.revision, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        first,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const proposal = submitRunProposal(
        first,
        run.id,
        { analysisResult: { summary: 'x' } },
        DEPS,
      ).proposal;
      const claimed = claimReviewerInvocation(
        first,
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
          settingsRevision: 1,
          serviceInstance: 'crashed-instance',
        },
        DEPS,
      );
      invocationId = claimed.id;
      // The operator requested cancellation while the call was in flight:
      // the invocation is 'cancelling' (non-terminal, barrier held) when
      // the process dies — the settle never happened.
      requestReviewerCancellation(first, claimed.id, DEPS);
      expect(getReviewerInvocation(first, claimed.id).status).toBe('cancelling');
    } finally {
      first.close();
    }

    // RESTART: reopen — the 'cancelling' state SURVIVES (durable barrier).
    app = openDatabase({ path: dbPath });
    const reopenedRun = getRun(app, 1)!;
    expect(getReviewerInvocation(app, invocationId).status).toBe('cancelling');
    // The barrier blocks a new claim for the run.
    const proposal = listProposals(app, { runId: reopenedRun.id })[0]!;
    await expectStatus(
      () =>
        claimReviewerInvocation(
          app,
          {
            runId: reopenedRun.id,
            proposalId: proposal.id,
            proposalDigest: proposal.proposalDigest,
            planRevisionId: proposal.planRevisionId,
            role: 'reviewer',
            routeAlias: 'fake-local',
            routeModel: 'fake-model',
            routeClassification: 'local',
            operatorConfirmedLocal: true,
            settingsRevision: 1,
            serviceInstance: 'post-restart',
          },
          DEPS,
        ),
      409,
    );
    // Round 3 (P1): a second cancel does NOT terminalize — the cancellation
    // request stands and the remote outcome is unconfirmed (a process-local
    // Map lookup is NOT proof of external termination, including after a
    // restart).
    await expectStatus(() => cancelActiveReviewerReview(app, reopenedRun.id, DEPS), 409);
    expect(getReviewerInvocation(app, invocationId).status).toBe('cancelling');
    // The DOCUMENTED, explicitly authorized recovery decision terminalizes
    // the invocation and releases the barrier.
    const abandoned = abandonUncertainReviewerReview(
      app,
      reopenedRun.id,
      { reason: 'restart orphan: operator accepted the remote uncertainty', invocationId },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(getReviewerInvocation(app, invocationId).status).toBe('abandoned');
    // A fresh claim now succeeds.
    const reclaimed = claimReviewerInvocation(
      app,
      {
        runId: reopenedRun.id,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 1,
        serviceInstance: 'post-restart',
      },
      DEPS,
    );
    expect(reclaimed.status).toBe('dispatched');
  });

  it('the single-active index covers ALL non-terminal statuses (migration v17)', () => {
    const rowIndex = app
      .statement<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'uq_reviewer_invocation_active'",
      )
      .get();
    expect(rowIndex).toBeDefined();
    expect(rowIndex!.sql).toContain("status IN ('dispatched', 'cancelling', 'uncertain')");

    // Functional proof: BOTH 'cancelling' AND 'uncertain' rows block a
    // second claim for the same run at the DATABASE level (not just the
    // store pre-check).
    const candidate = seedReviewingRun();
    const claimed = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 1,
        serviceInstance: 'first',
      },
      DEPS,
    );
    requestReviewerCancellation(app, claimed.id, DEPS);
    expect(getReviewerInvocation(app, claimed.id).status).toBe('cancelling');
    const bypassInsert = (id: string, status: string): void => {
      app
        .statement(
          `INSERT INTO reviewer_invocations
             (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias,
              route_model, route_classification, operator_confirmed_local, settings_revision,
              probe_evidence, status, failure_code, failure_reason, result, dispatched_at,
              terminal_at, service_instance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          id,
          runId,
          candidate.proposalId,
          candidate.proposalDigest,
          candidate.planRevisionId,
          'reviewer',
          'fake-local',
          'fake-model',
          'local',
          1,
          1,
          status,
          '2026-12-07T12:00:00.000Z',
          'bypass',
        );
    };
    // Bypass the store pre-check: the UNIQUE index itself must refuse.
    expect(() => bypassInsert('bypass-claim', 'dispatched')).toThrow(/UNIQUE/);
    // 'cancelling' -> 'uncertain' (durable uncertainty): the barrier still
    // holds at the database level.
    markUncertainReviewerInvocation(
      app,
      claimed.id,
      { localSettlementReason: 'local_abort: test' },
      DEPS,
    );
    expect(getReviewerInvocation(app, claimed.id).status).toBe('uncertain');
    expect(() => bypassInsert('bypass-claim-2', 'dispatched')).toThrow(/UNIQUE/);
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 3 (REVIEW_FAILED, request e06c94ae): P1 — the review's
// cancellation barrier must NOT equate LOCAL request termination with REMOTE
// provider termination: a local abort/timeout (or a process-local Map
// lookup) is never proof of external settlement; the barrier holds until an
// OBSERVED response terminalizes it or the documented, explicitly authorized
// recovery decision (abandon) does. P2 — incomplete operation identity
// combinations fail closed (a create requires recorded absent evidence; a
// change requires its recorded base).
// ---------------------------------------------------------------------------

describe('P1 round 3 — remote-vs-local settlement and the durable barrier', () => {
  it('a provider that CONTINUES processing after the client disconnects: no second external call while uncertain', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    let receivedRequests = 0;
    let remoteWorkDone = false;
    // A fetch that RECEIVES the request (counts it) and then waits for the
    // caller's abort; the "provider" KEEPS WORKING afterwards — the remote
    // outcome is independent of the local settlement.
    const continuingFetch: typeof fetch = (async (
      _input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1],
    ) => {
      receivedRequests += 1;
      await new Promise<void>((resolve) => {
        const signal = init?.signal;
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      // The client disconnected — the provider keeps processing.
      setTimeout(() => {
        remoteWorkDone = true;
      }, 50);
      throw new Error('client disconnected');
    }) as unknown as typeof fetch;

    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: continuingFetch } },
    );
    // Wait until the request actually reached the "provider".
    for (let attempt = 0; attempt < 200 && receivedRequests === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(receivedRequests).toBe(1);

    const cancelled = cancelActiveReviewerReview(app, runId, DEPS);
    expect(cancelled.status).toBe('cancelling');
    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    const invocation = listReviewerInvocations(app, { runId })[0]!;
    expect(result.invocation.status).toBe('uncertain');
    expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');

    // The remote work COMPLETED after the local settlement — but the remote
    // settlement was NEVER observed: the invocation stays uncertain.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(remoteWorkDone).toBe(true);
    expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');

    // No second external call can start while the outcome is uncertain:
    // the redispatch is refused BEFORE any request reaches the provider.
    await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
    expect(receivedRequests).toBe(1);

    // The documented recovery decision releases the barrier (and makes no
    // provider call of its own).
    const abandoned = abandonUncertainReviewerReview(
      app,
      runId,
      {
        reason: 'provider continued after disconnect; operator accepted the uncertainty',
        invocationId: invocation.id,
      },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
    expect(receivedRequests).toBe(1);
  });

  it('a LOCAL timeout is not remote confirmation: uncertain + the barrier holds', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // A fetch that hangs until the timeout signal fires — a real fetch
    // rejects with a TimeoutError (no response observed).
    const timeoutFetch: typeof fetch = (async (
      _input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1],
    ) => {
      await new Promise<void>((_, reject) => {
        const fail = (): void => {
          const error = new Error('The operation was aborted due to timeout');
          error.name = 'TimeoutError';
          reject(error);
        };
        const signal = init?.signal;
        if (signal?.aborted === true) {
          fail();
          return;
        }
        signal?.addEventListener('abort', fail, { once: true });
      });
      throw new Error('unreachable');
    }) as unknown as typeof fetch;

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: timeoutFetch, timeoutMs: 30 } },
    );

    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('provider_settlement_uncertain');
    const invocation = listReviewerInvocations(app, { runId })[0]!;
    expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
    expect(getReviewerInvocation(app, invocation.id).failureReason).toContain('local_timeout');
    // The barrier holds: redispatch is refused while uncertain.
    await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
    const abandoned = abandonUncertainReviewerReview(
      app,
      runId,
      { reason: 'timeout: operator accepted the remote uncertainty', invocationId: invocation.id },
      DEPS,
    );
    expect(abandoned.status).toBe('abandoned');
  });

  it('a cancel from a DIFFERENT service process records the request; only an observed response terminalizes', async () => {
    const dbPath = join(sandboxRoot, 'cross-process.sqlite');
    const dbA = openDatabase({ path: dbPath });
    const fake = await makeFake(reviewerResponse());
    let runIdA = 0;
    try {
      runMigrations(dbA, allMigrations);
      saveProviderSettings(
        dbA,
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
      const projId = Number(
        dbA
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
      );
      const localCardId = Number(
        dbA
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(projId).lastInsertRowid,
      );
      let run = createRun(dbA, { cardId: localCardId, projectId: projId, goal: 'feature' }, DEPS);
      run = transitionRun(
        dbA,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(dbA, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(dbA, run.id, revision.revision, DEPS);
      run = transitionRun(
        dbA,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        dbA,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      submitRunProposal(dbA, run.id, { analysisResult: { summary: 'x' } }, DEPS);
      runIdA = run.id;

      // Process A dispatches with a gated role call (the probe uses the
      // real transport against the fake).
      const gate = gatedFetch(fetch);
      const dispatchPromise = dispatchReviewerReview(
        dbA,
        runIdA,
        {},
        { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl }, serviceInstance: 'process-a' },
      );
      await gate.entered;

      // Process B: a SECOND connection — its controller Map is EMPTY. Its
      // cancel RECORDS the request; it cannot abort A's call and must NOT
      // infer external termination from its own (empty) Map.
      const dbB = openDatabase({ path: dbPath });
      try {
        const cancelled = cancelActiveReviewerReview(dbB, runIdA, DEPS);
        expect(cancelled.status).toBe('cancelling');
        const invocation = listReviewerInvocations(dbA, { runId: runIdA })[0]!;
        expect(getReviewerInvocation(dbA, invocation.id).status).toBe('cancelling');
        // A redispatch attempt (from B) is refused while A's call is
        // unsettled — the database barrier spans processes.
        await expectStatus(() => dispatchReviewerReview(dbB, runIdA, {}, DEPS), 409);
      } finally {
        dbB.close();
      }

      // A's call completes with an OBSERVED response — the independent
      // support that terminalizes the cancellation (never A's or B's local
      // Map state).
      gate.release({ validResponse: true });
      const result = await dispatchPromise;
      expect(result.status).toBe('not-applied');
      expect(result.applied).toBe(false);
      const invocation = listReviewerInvocations(dbA, { runId: runIdA })[0]!;
      expect(getReviewerInvocation(dbA, invocation.id).status).toBe('cancelled');
      expect(getRun(dbA, runIdA)?.state).toBe('reviewing');
    } finally {
      dbA.close();
    }
  }, 30_000);

  it('fails closed on an edit row whose base identity is missing (round 3, P2)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedPatchProposal([{ relPath: 'src/x.ts', content: 'new content' }]);
    // Null out the base column (a legacy/incomplete record): the edit's
    // base evidence is missing — fail closed. A create is accepted ONLY
    // with recorded absent evidence; a change cannot be verified without
    // its recorded base.
    seedOperationIdentity(candidate.proposalId, 'src/x.ts', 'base_identity', null);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_tampered');
    expect(result.invocation.failureReason).toContain('base identity is missing');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });
});

describe('P1 round 3 coverage — the remaining fail-closed edges', () => {
  it('fails closed when a move destination object is missing (moved content unreadable)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // The source row's base is stored; the DESTINATION row's proposed
    // digest points at an object that was never stored — the moved content
    // cannot be verified: fail closed (never identities alone).
    const sourceBase = storeProposedContent(app, 'moved content', { privateDataDir: privateDir() });
    const missingDigest = sha256Hex('never stored moved bytes');
    seedPatchProposal([
      {
        relPath: 'src/a.ts',
        beforeIdentity: {
          kind: 'file',
          size: sourceBase.size,
          mode: 0o644,
          executable: false,
          digest: sourceBase.digest,
        },
        afterIdentity: { kind: 'absent' },
      },
      {
        relPath: 'src/b.ts',
        beforeIdentity: { kind: 'absent', moveTo: 'src/a.ts' },
        afterIdentity: {
          kind: 'file',
          digest: missingDigest,
          size: 10,
          mode: 0o644,
          executable: false,
          moveTo: 'src/a.ts',
        },
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_unavailable');
    expect(result.invocation.failureReason).toContain('src/b.ts');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('fails closed when a SECOND base pushes the total over the delivery bound (base charge)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    // Each base is within the per-object bound, but the running total
    // (two bases + contents) exceeds the delivery bound: the base charge
    // fails closed before any content is transmitted.
    const bigBase = 'B'.repeat(120 * 1024);
    const baseStored = storeProposedContent(app, bigBase, { privateDataDir: privateDir() });
    seedPatchProposal([
      {
        relPath: 'src/one.ts',
        beforeIdentity: {
          kind: 'file',
          size: baseStored.size,
          mode: 0o644,
          executable: false,
          digest: baseStored.digest,
        },
        content: 'small',
      },
      {
        relPath: 'src/two.ts',
        beforeIdentity: {
          kind: 'file',
          size: baseStored.size,
          mode: 0o644,
          executable: false,
          digest: baseStored.digest,
        },
        content: 'small',
      },
    ]);

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        privateDataDir: privateDir(),
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('proposal_content_too_large');
    expect(result.invocation.failureReason).toContain('delivery bound');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('an externally-recorded uncertainty stops the in-flight flow (not-applied, stays uncertain)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const gate = gatedFetch(fetch);
    const dispatchPromise = dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: gate.fetchImpl } },
    );
    await gate.entered;
    const inFlight = getActiveReviewerInvocation(app, runId)!;
    // Defense in depth: the invocation is recorded UNCERTAIN while the call
    // is in flight (e.g. by a recovery path); the flow's stop points must
    // honor it — the late outcome is not applied and the state is not
    // rewritten.
    markUncertainReviewerInvocation(
      app,
      inFlight.id,
      { localSettlementReason: 'external recovery marker' },
      DEPS,
    );
    gate.release({ error: new Error('late transport failure') });

    const result = await dispatchPromise;
    expect(result.status).toBe('not-applied');
    expect(result.applied).toBe(false);
    expect(result.failureCode).toBe('cancelled_during_call');
    expect(getReviewerInvocation(app, inFlight.id).status).toBe('uncertain');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
  });

  it('records a TERMINAL provider failure when the role call observes an HTTP error response (remote settled)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // The role call receives an HTTP 500 RESPONSE — the remote settled (the
    // request completed at the protocol level): a terminal provider failure,
    // never durable uncertainty and never a finding.
    const failingFetch: typeof fetch = (async () =>
      new Response('upstream boom', { status: 500 })) as unknown as typeof fetch;
    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: failingFetch } },
    );

    expect(result.status).toBe('failed');
    expect(result.applied).toBe(false);
    expect(result.invocation.status).toBe('failed');
    expect(result.failureCode).toBe('provider_transient');
    expect(result.invocation.failureReason).toContain('HTTP 500');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(
      true,
    );
    // The run stays usable: a fresh dispatch is allowed (safe re-review).
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 4 (REVIEW_FAILED, request 29b2df75, P1): an INTERRUPTED
// response BODY must never release the single-active barrier. fetch resolves
// on response HEADERS, not body completion: a provider that flushes 200
// headers and then delays/disconnects the body (or declares an oversized
// body refused before consumption) has NOT proved remote settlement. The
// outcome is recorded as DURABLE UNCERTAINTY ('response_incomplete') and the
// barrier holds until verified settlement or an explicit recovery decision.
// ---------------------------------------------------------------------------

/**
 * A REAL HTTP provider that flushes response headers and then DELAYS the
 * body indefinitely: the client's fetch resolves on headers, but the body
 * never completes — the remote may still be processing/generating. Counts
 * requests and tracks whether the handler is still active.
 *
 * Round 5 (P1, request 0e3cc190): the same provider serves NON-2xx statuses
 * (`status`, default 200) — a proxy/provider can flush error headers and
 * keep processing, so headers alone are never completion. `completeBody`
 * writes a COMPLETE error body and ends the response (a settled
 * observation); `destroyAfterHeaders` disconnects mid-body (a failed read).
 */
async function startDelayedBodyProvider(
  options: {
    declaredOversize?: boolean;
    /** Response status (default 200). */
    status?: number;
    /** When set, the COMPLETE body is written and the response ends. */
    completeBody?: string;
    /** Flush headers, then DESTROY the connection (a disconnect mid-body). */
    destroyAfterHeaders?: boolean;
  } = {},
): Promise<{
  url: string;
  requestCount: () => number;
  stillProcessing: () => boolean;
  close: () => Promise<void>;
}> {
  const status = options.status ?? 200;
  let requests = 0;
  let processing = false;
  const server = createServer((req, res) => {
    requests += 1;
    req.on('data', () => {});
    req.on('end', () => {
      processing = true;
      if (options.declaredOversize === true) {
        // Declare an oversized body, then flush headers + a partial chunk
        // and never complete (the client refuses BEFORE consuming).
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': String(5 * 1024 * 1024),
        });
        res.flushHeaders();
        res.write('{"partial":');
        return;
      }
      if (options.completeBody !== undefined) {
        // A COMPLETE error/success body — the response settled.
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(options.completeBody);
        return;
      }
      if (options.destroyAfterHeaders === true) {
        // Flush headers, then DESTROY the connection: the client's body
        // read fails with a network error (a disconnect, not a timeout).
        res.writeHead(status, { 'content-type': 'application/json' });
        res.flushHeaders();
        res.destroy();
        return;
      }
      // Flush headers (round 5: ANY status) — the client's fetch resolves
      // here; the body never completes (the remote keeps "processing").
      res.writeHead(status, { 'content-type': 'application/json' });
      res.flushHeaders();
    });
  });
  await new Promise<void>((resolve): void => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requestCount: () => requests,
    stillProcessing: () => processing,
    close: async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}

describe('P1 round 4 — an interrupted response body never releases the barrier', () => {
  it('a timeout DURING the body read (headers flushed, body delayed) is DURABLE UNCERTAINTY — no second provider call while unsettled', async () => {
    const delayed = await startDelayedBodyProvider();
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url); // the probe stays on the healthy fake
      seedReviewingRun();

      // The ROLE call is redirected to the delayed provider. The timeout
      // elapses DURING the body read — headers were observed, the body
      // never completed.
      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        {
          ...DEPS,
          privateDataDir: privateDir(),
          providerDeps: {
            timeoutMs: 80,
            fetchImpl: (async (
              _url: Parameters<typeof fetch>[0],
              init: Parameters<typeof fetch>[1],
            ): Promise<Response> =>
              fetch(`${delayed.url}/v1/chat/completions`, init)) as unknown as typeof fetch,
          },
        },
      );

      expect(result.status).toBe('not-applied');
      expect(result.failureCode).toBe('provider_settlement_uncertain');
      const invocation = listReviewerInvocations(app, { runId })[0]!;
      expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
        'response_incomplete',
      );
      // The provider received exactly ONE request and is STILL processing
      // (the body never completed) — the remote settlement is unobserved.
      expect(delayed.requestCount()).toBe(1);
      expect(delayed.stillProcessing()).toBe(true);
      // No second provider call can start while the outcome is uncertain.
      await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
      expect(delayed.requestCount()).toBe(1);
      // The documented recovery decision releases the barrier (and makes no
      // provider call of its own).
      const abandoned = abandonUncertainReviewerReview(
        app,
        runId,
        {
          reason: 'interrupted body: operator accepted the uncertainty',
          invocationId: invocation.id,
        },
        DEPS,
      );
      expect(abandoned.status).toBe('abandoned');
      expect(delayed.requestCount()).toBe(1);
    } finally {
      await delayed.close();
    }
  });

  it('a DECLARED-oversize body (refused BEFORE consumption) is DURABLE UNCERTAINTY — the provider may still be generating it', async () => {
    const delayed = await startDelayedBodyProvider({ declaredOversize: true });
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url);
      seedReviewingRun();

      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        {
          ...DEPS,
          privateDataDir: privateDir(),
          providerDeps: {
            timeoutMs: 500,
            fetchImpl: (async (
              _url: Parameters<typeof fetch>[0],
              init: Parameters<typeof fetch>[1],
            ): Promise<Response> =>
              fetch(`${delayed.url}/v1/chat/completions`, init)) as unknown as typeof fetch,
          },
        },
      );

      expect(result.status).toBe('not-applied');
      expect(result.failureCode).toBe('provider_settlement_uncertain');
      const invocation = listReviewerInvocations(app, { runId })[0]!;
      expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
        'response_incomplete',
      );
      // The provider received exactly ONE request; the oversized body was
      // refused before consumption — the remote may still be generating it.
      expect(delayed.requestCount()).toBe(1);
      expect(delayed.stillProcessing()).toBe(true);
      // No second provider call while the outcome is uncertain.
      await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
      expect(delayed.requestCount()).toBe(1);
    } finally {
      await delayed.close();
    }
  });

  it('a COMPLETELY observed terminal error response stays a TERMINAL provider failure (never uncertainty) — separately testable (round 4, P1)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // A 503 with a COMPLETE body: the request completed at the protocol
    // level — the remote settled. Terminal provider failure, no barrier
    // hold, safe re-review path.
    const failingFetch: typeof fetch = (async () =>
      new Response('service unavailable', { status: 503 })) as unknown as typeof fetch;
    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, providerDeps: { fetchImpl: failingFetch } },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.status).toBe('failed');
    expect(result.failureCode).toBe('provider_transient');
    expect(result.invocation.failureReason).toContain('HTTP 503');
    // The run stays usable: a fresh dispatch is allowed immediately.
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.status).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 5 (REVIEW_FAILED, request 0e3cc190, P1): NON-SUCCESS
// statuses follow the SAME bounded, cancellation-aware body-consumption rule.
// fetch resolves on response HEADERS: a proxy or provider can flush 401/403/
// 503 headers and keep processing or generating the response — headers alone
// are NEVER proof of completion. An error response whose body is NOT fully
// observed (held open until the call budget elapses, disconnected mid-body,
// or declared-oversize refused before consumption) records DURABLE
// UNCERTAINTY; a COMPLETELY consumed error response stays a TERMINAL provider
// failure (the remote settled).
// ---------------------------------------------------------------------------

describe('P1 round 5 — non-success statuses: headers alone are never completion', () => {
  /** Redirect the ROLE call to the delayed provider (the probe stays on the healthy fake). */
  function redirectFetch(url: string): typeof fetch {
    return (async (
      _url: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1],
    ): Promise<Response> => fetch(`${url}/v1/chat/completions`, init)) as unknown as typeof fetch;
  }

  it.each([401, 403, 503] as const)(
    'an HTTP %d with the body held open is DURABLE UNCERTAINTY — no review, no state advance, redispatch conflicts',
    async (status) => {
      const delayed = await startDelayedBodyProvider({ status });
      try {
        const fake = await makeFake(reviewerResponse());
        saveLocalSettings(fake.url); // the probe stays on the healthy fake
        const candidate = seedReviewingRun();

        // The timeout elapses DURING the error body read — headers were
        // observed, the body never completed.
        const result = await dispatchReviewerReview(
          app,
          runId,
          {},
          {
            ...DEPS,
            privateDataDir: privateDir(),
            providerDeps: { timeoutMs: 80, fetchImpl: redirectFetch(delayed.url) },
          },
        );

        expect(result.status).toBe('not-applied');
        expect(result.failureCode).toBe('provider_settlement_uncertain');
        const invocation = listReviewerInvocations(app, { runId })[0]!;
        expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
        expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
          'response_incomplete',
        );
        // No review and NO state advancement: the run stays reviewing.
        expect(getRun(app, runId)?.state).toBe('reviewing');
        expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
        // The provider received exactly ONE request and is STILL processing
        // (the body never completed) — the remote settlement is unobserved.
        expect(delayed.requestCount()).toBe(1);
        expect(delayed.stillProcessing()).toBe(true);
        // No second provider call can start while the outcome is uncertain.
        await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
        expect(delayed.requestCount()).toBe(1);
      } finally {
        await delayed.close();
      }
    },
  );

  it('a DISCONNECT during an error body (headers flushed, connection destroyed) is DURABLE UNCERTAINTY', async () => {
    const delayed = await startDelayedBodyProvider({ status: 503, destroyAfterHeaders: true });
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url);
      const candidate = seedReviewingRun();

      // The body read fails with a NETWORK error (a disconnect, not a
      // timeout): headers were observed, the body never completed.
      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        {
          ...DEPS,
          privateDataDir: privateDir(),
          providerDeps: { timeoutMs: 2000, fetchImpl: redirectFetch(delayed.url) },
        },
      );

      expect(result.status).toBe('not-applied');
      expect(result.failureCode).toBe('provider_settlement_uncertain');
      const invocation = listReviewerInvocations(app, { runId })[0]!;
      expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
        'response_incomplete',
      );
      expect(getRun(app, runId)?.state).toBe('reviewing');
      expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
      expect(delayed.requestCount()).toBe(1);
      // No second provider call while the outcome is uncertain.
      await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
      expect(delayed.requestCount()).toBe(1);
    } finally {
      await delayed.close();
    }
  });

  it('a DECLARED-oversize NON-2xx body (refused BEFORE consumption) is DURABLE UNCERTAINTY', async () => {
    const delayed = await startDelayedBodyProvider({ status: 503, declaredOversize: true });
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url);
      const candidate = seedReviewingRun();

      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        {
          ...DEPS,
          privateDataDir: privateDir(),
          providerDeps: { timeoutMs: 500, fetchImpl: redirectFetch(delayed.url) },
        },
      );

      expect(result.status).toBe('not-applied');
      expect(result.failureCode).toBe('provider_settlement_uncertain');
      const invocation = listReviewerInvocations(app, { runId })[0]!;
      expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
        'response_incomplete',
      );
      expect(getRun(app, runId)?.state).toBe('reviewing');
      expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
      // The oversized error body was refused before consumption — the remote
      // may still be generating it: exactly ONE request, no second call.
      expect(delayed.requestCount()).toBe(1);
      expect(delayed.stillProcessing()).toBe(true);
      await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
      expect(delayed.requestCount()).toBe(1);
    } finally {
      await delayed.close();
    }
  });

  it('a COMPLETE non-2xx error body stays a TERMINAL provider failure (the remote settled) — a fresh dispatch is allowed', async () => {
    const delayed = await startDelayedBodyProvider({
      status: 503,
      completeBody: 'service unavailable',
    });
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url);
      seedReviewingRun();

      // The 503 error body was FULLY consumed: the request completed at the
      // protocol level — terminal provider failure, never uncertainty.
      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        { ...DEPS, providerDeps: { fetchImpl: redirectFetch(delayed.url) } },
      );

      expect(result.status).toBe('failed');
      expect(result.invocation.status).toBe('failed');
      expect(result.failureCode).toBe('provider_transient');
      expect(result.invocation.failureReason).toContain('HTTP 503');
      expect(delayed.requestCount()).toBe(1);
      // The run stays usable: a fresh dispatch is allowed immediately.
      const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
      expect(retry.status).toBe('completed');
    } finally {
      await delayed.close();
    }
  });

  it('a COMPLETE auth-error body stays the TERMINAL auth provider failure (not uncertainty)', async () => {
    const delayed = await startDelayedBodyProvider({ status: 401, completeBody: 'denied' });
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url);
      seedReviewingRun();

      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        { ...DEPS, providerDeps: { fetchImpl: redirectFetch(delayed.url) } },
      );

      expect(result.status).toBe('failed');
      expect(result.invocation.status).toBe('failed');
      expect(result.failureCode).toBe('provider_error');
      expect(result.invocation.failureReason).toContain('authentication failed');
      // The run stays usable: a fresh dispatch is allowed immediately.
      const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
      expect(retry.status).toBe('completed');
    } finally {
      await delayed.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F5-1 review round 6 (REVIEW_FAILED, request 2438ae56, P2): the response
// byte bound is enforced DURING consumption by a shared byte-counting
// streaming reader. A streamed non-2xx body without Content-Length crossing
// the cap WHILE STILL OPEN fails closed as 'response_incomplete' (durable
// uncertainty; the single-active barrier holds) — the cap-crossing is
// classified, not a read failure at the call budget. The old text() path
// buffered the whole body and only settled at the timeout.
// ---------------------------------------------------------------------------

describe('P2 round 6 — the byte bound is enforced during consumption', () => {
  it('a streamed 503 without Content-Length crossing the cap while the provider holds the connection open is DURABLE UNCERTAINTY (cap-crossing classification) — the barrier holds', async () => {
    // A real HTTP provider streaming 5 x 1 MiB chunks (5 MiB > the 4 MiB
    // cap) with CHUNKED encoding (no Content-Length), then HOLDING the
    // connection open (the body never ends; the remote keeps processing).
    let written = 0;
    let processing = false;
    const provider = createServer((req, res) => {
      res.on('error', () => {});
      req.on('data', () => {});
      req.on('end', () => {
        processing = true;
        res.writeHead(503, { 'content-type': 'application/octet-stream' });
        for (let index = 0; index < 5; index += 1) {
          res.write(Buffer.alloc(1024 * 1024, 120));
          written += 1;
        }
        // holdOpen: the connection stays open; the body never ends.
      });
    });
    await new Promise<void>((resolve): void => {
      provider.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${String((provider.address() as { port: number }).port)}`;
    try {
      const fake = await makeFake(reviewerResponse());
      saveLocalSettings(fake.url); // the probe stays on the healthy fake
      const candidate = seedReviewingRun();

      const result = await dispatchReviewerReview(
        app,
        runId,
        {},
        {
          ...DEPS,
          privateDataDir: privateDir(),
          providerDeps: {
            timeoutMs: 5000,
            fetchImpl: (async (
              _url: Parameters<typeof fetch>[0],
              init: Parameters<typeof fetch>[1],
            ): Promise<Response> =>
              fetch(`${url}/v1/chat/completions`, init)) as unknown as typeof fetch,
          },
        },
      );

      expect(result.status).toBe('not-applied');
      expect(result.failureCode).toBe('provider_settlement_uncertain');
      const invocation = listReviewerInvocations(app, { runId })[0]!;
      expect(getReviewerInvocation(app, invocation.id).status).toBe('uncertain');
      // The CAP CROSSING is the classified cause (not a read failure at the
      // call budget — the old text() path waited the full budget).
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain('exceeds the');
      expect(getReviewerInvocation(app, invocation.id).failureReason).toContain(
        'response_incomplete',
      );
      // No review, no state advancement; the provider is STILL processing
      // (holding the open connection) — the remote outcome is unconfirmed.
      expect(getRun(app, runId)?.state).toBe('reviewing');
      expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
      expect(processing).toBe(true);
      expect(written).toBe(5);
      // The barrier holds: no second provider call while uncertain.
      await expectStatus(() => dispatchReviewerReview(app, runId, {}, DEPS), 409);
      expect(written).toBe(5);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        provider.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });
});

// --- F5-3 slice 3: route-targeted fallback dispatch -------------------------
// The FALLBACK re-dispatch binds the schedule's recorded target route: the
// phase-1 gates recheck it (configured alias + local-only), the claim binds
// it, the probe capability-verifies the target's OWN alias, the
// revalidation + the role call target it. An impermissible target is the
// DISCRIMINATED typed refusal (the scheduler settles+pauses it) — never a
// silent re-target onto another route.
describe('route-targeted fallback dispatch (F5-3 slice 3)', () => {
  function saveTargetedSettings(
    endpoint: string,
    models: Array<{
      alias: string;
      classification: 'local' | 'cloud' | 'unknown';
      operatorConfirmedLocal: boolean;
    }> = [
      { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'fake-alt', classification: 'local', operatorConfirmedLocal: true },
    ],
  ): ReturnType<typeof saveProviderSettings> {
    return saveProviderSettings(
      app,
      {
        endpoint,
        defaultModel: 'fake-local',
        models,
        roleOverrides: {},
        reviewerAlternatives: models.filter((m) => m.alias !== 'fake-local').map((m) => m.alias),
      },
      0,
      DEPS,
    );
  }

  function targetedInput(
    candidate: { proposalId: string; proposalDigest: string; planRevisionId: number },
    over: Partial<ReviewDispatchInput> = {},
  ): ReviewDispatchInput {
    return {
      targetRouteAlias: 'fake-alt',
      expectedBinding: {
        settingsRevision: loadProviderSettings(app)!.revision,
        routeAlias: 'fake-alt',
        proposalId: candidate.proposalId,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
      },
      ...over,
    };
  }

  it('dispatches a PERMITTED fallback on the target route (claim + call + review)', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveTargetedSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, targetedInput(candidate), DEPS);

    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    expect(result.invocation.routeAlias).toBe('fake-alt');
    expect(result.invocation.routeModel).toBe('fake-alt');
    // The reviewer call targeted the fallback alias ITSELF.
    const calls = fake
      .requests()
      .filter((r) => r.url.includes('/chat/completions'))
      .map((r) => (r.body as { model?: string }).model);
    expect(calls).toContain('fake-alt');
    expect(getRun(app, runId)?.state).toBe('awaiting_acceptance');
  });

  it('refuses a fallback whose target is no longer configured — typed refusal, no claim', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local'] });
    saveTargetedSettings(fake.url);
    // A legitimate settings save REMOVES the alternative (revision bumps).
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      1,
      DEPS,
    );
    const candidate = seedReviewingRun();

    await expectStatus(
      () => dispatchReviewerReview(app, runId, targetedInput(candidate), DEPS),
      409,
      'no longer a configured alias',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('refuses a LOCAL-ONLY fallback onto a CLOUD target — typed refusal, never re-targeted', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local', 'fake-alt'] });
    saveTargetedSettings(fake.url, [
      { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'fake-alt', classification: 'cloud', operatorConfirmedLocal: false },
    ]);
    const candidate = seedReviewingRun();

    await expectStatus(
      () => dispatchReviewerReview(app, runId, targetedInput(candidate, { localOnly: true }), DEPS),
      409,
      'local-only reviewer route is no longer permitted',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
    expect(reviewerCallBodies(fake)).toHaveLength(0);
  });

  it('fails the fallback CLOSED when the endpoint does not offer the target (capability_denied)', async () => {
    // The target IS configured, but the endpoint does not serve it: the
    // target's OWN probe evidence refuses it (never the default model's
    // headline results).
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local'] });
    saveTargetedSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, targetedInput(candidate), DEPS);

    expect(result.status).toBe('failed');
    expect(result.applied).toBe(false);
    expect(result.failureCode).toBe('capability_denied');
    expect(result.invocation.routeAlias).toBe('fake-alt');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('revalidates the TARGET before transmission (removed at the same revision during the probe: settings_drifted)', async () => {
    const fake = await makeFake(reviewerResponse(), {
      models: ['fake-local', 'fake-alt'],
      latencyMs: 600,
    });
    saveTargetedSettings(fake.url);
    const candidate = seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, targetedInput(candidate), DEPS);
    await waitForClaim(runId);
    // Hand-edited drift: the SAME revision, but the target is no longer
    // configured — the pre-transmission revalidation of the BOUND route
    // refuses before anything is sent.
    app
      .statement('UPDATE provider_settings SET models_json = ? WHERE id = 1')
      .run(
        JSON.stringify([
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        ]),
      );

    const result = await dispatchPromise;
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('settings_drifted');
    expect(result.invocation.failureReason).toContain('fake-alt');
    expect(reviewerCallBodies(fake)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('refuses a route-targeted dispatch without an expected binding (caller error)', async () => {
    const fake = await makeFake(reviewerResponse(), { models: ['fake-local'] });
    saveTargetedSettings(fake.url, [
      { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
    ]);
    seedReviewingRun();

    await expectStatus(
      () => dispatchReviewerReview(app, runId, { targetRouteAlias: 'removed-alt' }, DEPS),
      400,
      'not a configured alias',
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });
});
