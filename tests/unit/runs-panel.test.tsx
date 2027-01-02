/**
 * Runs panel component tests (F3.5): the approval & replan UI under
 * jsdom — run list + creation, planner flow (submitted / provider-
 * failed), plan display, approve/reject/reject-terminate decisions,
 * blocked questions, cancel/resume, terminal states, the K2/K3/K4/K8
 * contracts and the A7 event-driven refresh. Also covers the runs-api
 * wrappers directly (the ask endpoint has no panel control yet —
 * questions arrive from the server side).
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Board } from '../../src/client/Board.js';
import { UNREACHABLE_MESSAGE } from '../../src/client/auth.js';
import {
  answerQuestion,
  applyCycleDecision,
  askQuestion,
  cancelRun,
  createRun,
  decide,
  executeCommand,
  getCycleCap,
  getRun,
  listRuns,
  planRun,
  requestCommandApproval,
  resumeRun,
} from '../../src/client/runs-api.js';
import type {
  CommandApprovalRecord,
  CycleCapOptions,
  CycleCheckRecord,
  PlanRevisionRecord,
  ResolvedCommandDisplay,
  RunDetail,
  RunQuestionRecord,
  ReviewSurface as ReviewSurfaceData,
  RunRecord,
} from '../../src/client/runs-api.js';
import type {
  CardRecord,
  CardWithLatest,
  ProjectDetail,
  ProjectRecord,
} from '../../src/client/board-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

// --- fixtures ---------------------------------------------------------------

const projectA: ProjectRecord = {
  id: 1,
  alias: 'Alpha',
  rootPath: 'D:/DEV/alpha',
  gitDetected: true,
  registeredAt: '2026-06-01T12:00:00.000Z',
  revision: 1,
};

const detailA: ProjectDetail = {
  project: projectA,
  exclusions: {
    static: [{ component: '.git', reason: 'Version-control metadata' }],
    privateData: { component: 'D:/app/data', reason: 'Application private data directory' },
  },
  capabilities: [{ id: 'tool.git', category: 'tool', status: 'supported', detail: 'git ok' }],
};

function card(partial: Partial<CardWithLatest> & Pick<CardRecord, 'id' | 'title'>): CardWithLatest {
  return {
    projectId: 1,
    area: 'default',
    details: '',
    status: 'open',
    revision: 1,
    createdAt: '2026-06-01T12:00:00.000Z',
    updatedAt: '2026-06-01T12:00:00.000Z',
    latestAttempt: null,
    ...partial,
  } as CardWithLatest;
}

function run(partial: Partial<RunRecord> & Pick<RunRecord, 'id'>): RunRecord {
  return {
    cardId: 10,
    projectId: 1,
    goal: 'Implement the feature',
    state: 'draft',
    stateVersion: 1,
    resumeState: null,
    resumeReason: null,
    createdAt: '2026-06-01T12:00:00.000Z',
    updatedAt: '2026-06-01T12:00:00.000Z',
    cycleExtension: 0,
    ...partial,
  };
}

/** A recorded check as the cycle-cap confirmation shows it. */
function checkRecord(partial: Partial<CycleCheckRecord> = {}): CycleCheckRecord {
  return {
    id: 1,
    proposalId: 'prop-1',
    checkKind: 'test',
    operationId: null,
    observedStatus: 'passed',
    observedDetail: null,
    source: 'recorded_execution',
    createdAt: '2026-06-01T12:00:00.000Z',
    ...partial,
  };
}

function planRevision(partial: Partial<PlanRevisionRecord> = {}): PlanRevisionRecord {
  return {
    id: 100,
    runId: 1,
    revision: 1,
    schemaVersion: 1,
    goal: 'Implement the feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'reviewer-alt' },
    readScope: ['src/'],
    commands: [],
    createdAt: '2026-06-01T12:00:00.000Z',
    frozen: false,
    frozenAt: null,
    ...partial,
  };
}

/** A resolved command display snapshot (the shape requestCommandApproval persists). */
function resolvedDisplay(partial: Partial<ResolvedCommandDisplay> = {}): ResolvedCommandDisplay {
  return {
    commandId: 'cmd-1',
    executable: '/workspace/run-1/node_modules/.bin/tool',
    plannedExecutable: 'tool',
    arguments: ['--flag', 'value'],
    workingDirectory: '/workspace/run-1',
    plannedWorkingDirectory: '.',
    purpose: 'Run the test suite',
    containment: 'contained',
    accessEffects: ['Writes inside the run workspace'],
    containmentStatus: {
      mode: 'contained',
      available: false,
      reason: 'no verified containment adapter on this platform',
      capabilities: [{ id: 'process.containment', status: 'unsupported' }],
    },
    ...partial,
  };
}

/** A pending command-approval record for the run-detail `pendingCommand`. */
function commandApproval(partial: Partial<CommandApprovalRecord> = {}): CommandApprovalRecord {
  return {
    id: 1,
    runId: 50,
    commandId: 'cmd-1',
    status: 'pending',
    display: resolvedDisplay(),
    requestedAt: '2026-06-02T12:00:00.000Z',
    resolvedAt: null,
    ...partial,
  };
}

// --- stateful runs router ----------------------------------------------------

interface RouterState {
  runsByCard: Record<number, number[]>;
  runById: Record<number, RunDetail>;
  /** 'submitted' | 'failed' — the scripted planner outcome. */
  planOutcome: 'submitted' | 'failed';
  /** Per-URL failure status overrides (typed envelopes). */
  failures?: Record<string, number>;
  /** URLs returning a NON-JSON error body (readError fallback). */
  nonJsonFailures?: Record<string, number>;
  /** Card ids whose run list stays pending until resolved (K3 tests). */
  deferRunsFor?: number;
  /** Successive /events poll responses; the LAST page repeats. */
  eventPages?: Array<{ events: unknown[]; nextCursor: number }>;
  /** Decision POSTs stay pending until resolved (K2 tests). */
  deferDecisionFor?: number;
  /** F5-2: per-run cycle-cap options (GET cycle-cap responses). */
  cycleCapByRun?: Record<number, CycleCapOptions>;
  reviewSurfaceByRun?: Record<number, ReviewSurfaceData>;
}

let state: RouterState;
let calls: Array<{ url: string; init: RequestInit | undefined }>;
let pendingRunResolvers: Array<(runs: RunRecord[]) => void> = [];
let pendingDecisionResolvers: Array<() => void> = [];
let nextRunId = 50;

function ok(payload: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => payload } as Response;
}

function envelope(status: number, payload: Record<string, unknown>): Response {
  return ok({ code: 'x', message: 'x', correlationId: 'x', retryable: false, ...payload }, status);
}

function bumpRun(runId: number, patch: Partial<RunRecord>): RunRecord {
  const detail = state.runById[runId]!;
  const updated: RunRecord = {
    ...detail.run,
    ...patch,
    stateVersion: detail.run.stateVersion + 1,
    updatedAt: '2026-06-02T12:00:00.000Z',
  };
  state.runById[runId] = { ...detail, run: updated };
  return updated;
}

function routeFetch(): (input: unknown, init?: RequestInit) => Promise<Response> {
  return async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });

    const base = url.split('?')[0] ?? url;
    const failureStatus = state.failures?.[base];
    if (failureStatus !== undefined) {
      return envelope(failureStatus, {
        code: 'internal_error',
        message: 'simulated server failure',
        correlationId: 'corr-fail-1',
        retryable: false,
      });
    }
    const nonJsonStatus = state.nonJsonFailures?.[base];
    if (nonJsonStatus !== undefined) {
      return {
        ok: false,
        status: nonJsonStatus,
        json: async () => {
          throw new Error('not json');
        },
      } as unknown as Response;
    }

    // Run list (GET /api/v1/runs?cardId=N).
    const listMatch = url.match(/^\/api\/v1\/runs\?cardId=(\d+)$/);
    if (listMatch !== null) {
      const cardId = Number(listMatch[1]);
      if (state.deferRunsFor === cardId) {
        return new Promise<Response>((resolve) => {
          pendingRunResolvers.push((resolved) => resolve(ok({ runs: resolved })));
        });
      }
      const ids = state.runsByCard[cardId] ?? [];
      return ok({ runs: ids.map((id) => state.runById[id]!.run) });
    }

    // Run create (POST /api/v1/runs).
    if (url === '/api/v1/runs' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { cardId: number; goal: string };
      const id = nextRunId++;
      const created = run({ id, cardId: body.cardId, goal: body.goal });
      state.runById[id] = {
        run: created,
        planRevisions: [],
        questions: [],
        decisions: [],
        failureReason: null,
        cycleCapPause: false,
      };
      state.runsByCard[body.cardId] = [...(state.runsByCard[body.cardId] ?? []), id];
      return ok({ run: created, duplicate: false }, 201);
    }

    // P04 review surface (GET /api/v1/runs/:id/review?expectedStateVersion=N).
    const reviewMatch = url.match(
      /^\/api\/v1\/runs\/(\d+)\/review(?:\?expectedStateVersion=(\d+))?$/,
    );
    if (reviewMatch !== null) {
      const surface = state.reviewSurfaceByRun?.[Number(reviewMatch[1])];
      if (surface === undefined) {
        return envelope(404, { code: 'not_found', message: 'no review surface' });
      }
      if (reviewMatch[2] !== undefined && Number(reviewMatch[2]) !== surface.stateVersion) {
        return ok(
          {
            error: 'stale_version',
            reason: 'Run was modified since it was read',
            readLink: `/api/v1/runs/${reviewMatch[1]}/review`,
          },
          409,
        );
      }
      return ok(surface);
    }
    if (url.match(/^\/api\/v1\/runs\/\d+\/review$/) !== null && init?.method === 'POST') {
      return ok({ dispatched: true });
    }
    // Acceptance (POST /api/v1/runs/:id/acceptance).
    const acceptanceMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/acceptance$/);
    if (acceptanceMatch !== null && init?.method === 'POST') {
      const updated = bumpRun(Number(acceptanceMatch[1]), { state: 'accepted' });
      return ok({ run: updated });
    }
    // Run detail (GET /api/v1/runs/:id).
    const detailMatch = url.match(/^\/api\/v1\/runs\/(\d+)$/);
    if (detailMatch !== null) {
      const id = Number(detailMatch[1]);
      const detail = state.runById[id];
      return detail === undefined
        ? envelope(404, { code: 'not_found', message: 'Run not found' })
        : ok(detail);
    }

    // Planner flow (POST /api/v1/runs/:id/plan).
    const planMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/plan$/);
    if (planMatch !== null && init?.method === 'POST') {
      const id = Number(planMatch[1]);
      const detail = state.runById[id]!;
      if (state.planOutcome === 'failed') {
        const failed = bumpRun(id, { state: 'failed' });
        // The server persists the failure reason on the run's detail
        // (the failed-transition event); the panel renders it from there
        // (F3 review P3, gap 12) — not from component state.
        state.runById[id] = {
          ...state.runById[id],
          failureReason: 'provider failure: endpoint authentication failed (HTTP 401)',
        };
        return ok({
          outcome: 'provider-failed',
          run: failed,
          providerFailure: 'endpoint authentication failed (HTTP 401)',
          duplicate: false,
        });
      }
      const revision = planRevision({
        id: 100 + detail.planRevisions.length,
        runId: id,
        revision: detail.planRevisions.length + 1,
      });
      const awaiting = bumpRun(id, { state: 'awaiting_plan_approval' });
      state.runById[id] = {
        ...state.runById[id],
        planRevisions: [...detail.planRevisions, revision],
      };
      return ok({
        outcome: 'plan-submitted',
        run: awaiting,
        planRevision: revision,
        roleCall: { role: 'coordinator', alias: 'local', usageStatus: 'recorded' },
        duplicate: false,
      });
    }

    // Decisions (POST /api/v1/runs/:id/decisions).
    const decisionMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/decisions$/);
    if (decisionMatch !== null && init?.method === 'POST') {
      const id = Number(decisionMatch[1]);
      if (state.deferDecisionFor === id) {
        return new Promise<Response>((resolve) => {
          pendingDecisionResolvers.push(() =>
            resolve(
              ok({
                decision: {
                  id: 'dec-1',
                  runId: id,
                  kind: 'plan',
                  decision: 'approve',
                  outcome: 'recorded',
                },
                run: state.runById[id]!.run,
                transition: { from: 'awaiting_plan_approval', to: 'executing' },
                duplicate: false,
              }),
            ),
          );
        });
      }
      const body = JSON.parse(String(init.body ?? '{}')) as {
        kind: string;
        decision: string;
        expectedRunVersion: number;
        targetPlanRevision?: number;
      };
      const detail = state.runById[id]!;
      const decisionRecord = {
        id: `dec-${String(nextRunId++)}`,
        runId: id,
        actor: 'owner',
        kind: body.kind,
        decision: body.decision,
        targetPlanRevision: body.targetPlanRevision ?? null,
        targetDigest: null,
        expectedRunVersion: body.expectedRunVersion,
        reason: null,
        createdAt: '2026-06-02T12:00:00.000Z',
        outcome: 'recorded',
        executable: null,
        arguments: null,
        workingDirectory: null,
        effectivePolicy: null,
      };
      let updated = detail.run;
      let planRevisions = detail.planRevisions;
      let pendingCommand = detail.pendingCommand;
      if (body.kind === 'plan' && body.decision === 'approve') {
        planRevisions = planRevisions.map((revision) =>
          revision.revision === body.targetPlanRevision
            ? { ...revision, frozen: true, frozenAt: '2026-06-02T12:00:00.000Z' }
            : revision,
        );
        updated = bumpRun(id, { state: 'executing' });
      } else if (body.kind === 'plan' && body.decision === 'reject') {
        updated = bumpRun(id, { state: 'planning' });
      } else if (body.kind === 'plan' && body.decision === 'reject-terminate') {
        updated = bumpRun(id, { state: 'rejected' });
      } else if (body.kind === 'command') {
        // grant OR deny both resolve the command-approval blocker back to
        // executing; the pending approval is resolved (cleared).
        updated = bumpRun(id, { state: 'executing' });
        pendingCommand = undefined;
      }
      state.runById[id] = {
        ...state.runById[id],
        planRevisions,
        decisions: [...detail.decisions, decisionRecord],
        run: updated,
        pendingCommand,
      };
      return ok({
        decision: decisionRecord,
        run: updated,
        transition: { from: detail.run.state, to: updated.state },
        duplicate: false,
      });
    }

    // Questions (POST .../questions + .../questions/:qid/answer).
    const questionMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/questions$/);
    if (questionMatch !== null && init?.method === 'POST') {
      const id = Number(questionMatch[1]);
      const detail = state.runById[id]!;
      const question: RunQuestionRecord = {
        id: 200 + detail.questions.length,
        runId: id,
        planRevisionId: detail.planRevisions[0]?.id ?? 1,
        question: 'Which database?',
        askedAt: '2026-06-02T12:00:00.000Z',
        answeredAt: null,
        answer: null,
        state: 'open',
      };
      const awaiting = bumpRun(id, { state: 'awaiting_answer' });
      state.runById[id] = { ...detail, questions: [...detail.questions, question], run: awaiting };
      return ok({ question, run: awaiting, duplicate: false }, 201);
    }
    const answerMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/questions\/(\d+)\/answer$/);
    if (answerMatch !== null && init?.method === 'POST') {
      const id = Number(answerMatch[1]);
      const questionId = Number(answerMatch[2]);
      const detail = state.runById[id]!;
      const questions = detail.questions.map((question) =>
        question.id === questionId
          ? {
              ...question,
              state: 'answered' as const,
              answer: 'SQLite',
              answeredAt: '2026-06-02T12:00:00.000Z',
            }
          : question,
      );
      const executing = bumpRun(id, { state: 'executing' });
      state.runById[id] = { ...detail, questions, run: executing };
      return ok({
        question: questions.find((q) => q.id === questionId)!,
        run: executing,
        duplicate: false,
      });
    }

    // Cancel / resume.
    const cancelMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/cancel$/);
    if (cancelMatch !== null && init?.method === 'POST') {
      const id = Number(cancelMatch[1]);
      const cancelled = bumpRun(id, { state: 'cancelled' });
      return ok({ run: cancelled, duplicate: false });
    }
    const resumeMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/resume$/);
    if (resumeMatch !== null && init?.method === 'POST') {
      const id = Number(resumeMatch[1]);
      const detail = state.runById[id]!;
      const resumed = bumpRun(id, {
        state: detail.run.resumeState ?? 'executing',
        resumeState: null,
        resumeReason: null,
      });
      return ok({ run: resumed, duplicate: false });
    }

    // F5-2 cycle-cap options (GET /api/v1/runs/:id/cycle-cap).
    const cycleCapMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/cycle-cap$/);
    if (cycleCapMatch !== null) {
      const id = Number(cycleCapMatch[1]);
      return ok(state.cycleCapByRun?.[id] ?? { available: false, reason: 'not a cycle-cap pause' });
    }

    // F5-2 cycle decisions (POST /api/v1/runs/:id/cycle-decisions).
    const cycleDecisionMatch = url.match(/^\/api\/v1\/runs\/(\d+)\/cycle-decisions$/);
    if (cycleDecisionMatch !== null && init?.method === 'POST') {
      const id = Number(cycleDecisionMatch[1]);
      const body = JSON.parse(String(init.body ?? '{}')) as {
        decision: string;
        targetDigest: string;
        expectedRunVersion: number;
        reason?: string;
      };
      const detail = state.runById[id]!;
      const decisionRecord = {
        id: `cyc-${String(nextRunId++)}`,
        runId: id,
        actor: 'owner',
        kind: 'cycle',
        decision: body.decision,
        targetPlanRevision: null,
        targetDigest: body.targetDigest,
        expectedRunVersion: body.expectedRunVersion,
        reason: body.reason ?? null,
        createdAt: '2026-06-02T12:00:00.000Z',
        outcome: 'recorded',
        executable: null,
        arguments: null,
        workingDirectory: null,
        effectivePolicy: null,
      };
      let updated = detail.run;
      if (body.decision === 'continue') {
        updated = bumpRun(id, {
          state: 'executing',
          cycleExtension: detail.run.cycleExtension + 1,
          resumeState: null,
          resumeReason: null,
        });
      } else if (body.decision === 'reject') {
        updated = bumpRun(id, { state: 'rejected', resumeState: null, resumeReason: null });
      } else if (body.decision === 'accept-unresolved') {
        updated = bumpRun(id, { state: 'accepted', resumeState: null, resumeReason: null });
      }
      state.runById[id] = {
        ...detail,
        decisions: [...detail.decisions, decisionRecord],
        run: updated,
      };
      return ok({
        decision: decisionRecord,
        run: updated,
        transition: { from: detail.run.state, to: updated.state },
        duplicate: false,
      });
    }

    // Board endpoints (the panel lives on the card screen).
    if (url === '/api/v1/projects') {
      return ok({ projects: [projectA] });
    }
    const projectDetailMatch = url.match(/^\/api\/v1\/projects\/(\d+)$/);
    if (projectDetailMatch !== null) {
      return ok(detailA);
    }
    if (url.startsWith('/api/v1/cards?') || url === '/api/v1/cards') {
      return ok({
        cards: [card({ id: 10, title: 'Card Ten' }), card({ id: 11, title: 'Card Eleven' })],
      });
    }
    const cardDetailMatch = url.match(/^\/api\/v1\/cards\/(\d+)$/);
    if (cardDetailMatch !== null) {
      const id = Number(cardDetailMatch[1]);
      return ok({
        card: card({ id, title: id === 10 ? 'Card Ten' : 'Card Eleven' }),
        attempts: [],
      });
    }
    // F6-5 recovery view: empty so the read-only panel renders its
    // empty state in these runs-panel tests.
    if (url.startsWith('/api/v1/recovery')) {
      return ok({
        operations: [],
        heldReservations: 0,
        pendingApprovals: 0,
        generatedAt: '2026-12-19T20:00:00.000Z',
      });
    }
    if (url.startsWith('/api/v1/events')) {
      const pages = state.eventPages;
      if (pages === undefined || pages.length === 0) {
        return ok({ events: [], nextCursor: 0 });
      }
      const page = pages.length > 1 ? pages.shift()! : pages[0]!;
      return ok(page);
    }

    return ok({});
  };
}

function resetState(): void {
  state = {
    runsByCard: {},
    runById: {},
    planOutcome: 'submitted',
  };
  calls = [];
  pendingRunResolvers = [];
  pendingDecisionResolvers = [];
  nextRunId = 50;
  vi.stubGlobal('fetch', routeFetch());
}

/** Seed a run (list + detail) for a card. */
function seedRun(cardId: number, runRecord: RunRecord, detail: Partial<RunDetail> = {}): void {
  state.runsByCard[cardId] = [...(state.runsByCard[cardId] ?? []), runRecord.id];
  state.runById[runRecord.id] = {
    run: runRecord,
    planRevisions: [],
    questions: [],
    decisions: [],
    failureReason: null,
    cycleCapPause: false,
    ...detail,
  };
}

// --- render + interaction helpers ---------------------------------------------

function renderBoard(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(Board));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await flush();
  }
}

function byTestId(testId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function text(testId: string): string {
  return byTestId(testId)?.textContent ?? '';
}

function click(testId: string): void {
  const element = byTestId(testId);
  expect(element, `element ${testId} not found`).toBeTruthy();
  act(() => {
    element?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function setInput(testId: string, value: string): void {
  const element = byTestId(testId) as HTMLInputElement | null;
  expect(element, `input ${testId} not found`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setCheckbox(testId: string): void {
  const element = byTestId(testId) as HTMLInputElement | null;
  expect(element, `checkbox ${testId} not found`).toBeTruthy();
  // A native click toggles the checkbox AND fires React's onChange.
  act(() => {
    element?.click();
  });
}

/** Open the card screen for a seeded card. */
async function openCard(cardId: number): Promise<void> {
  renderBoard();
  await settle();
  click(`card-${String(cardId)}`);
  await settle();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  window.history.pushState({}, '', '/');
  resetState();
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
});

// --- tests ---------------------------------------------------------------------

describe('runs panel — list + creation', () => {
  it('shows the empty state and creates a run from the card screen', async () => {
    await openCard(10);
    expect(byTestId('runs-panel')).not.toBeNull();
    expect(text('no-runs')).toContain('No runs yet');
    expect(text('runs-loading')).toBe('');

    const createButton = byTestId('create-run-button') as HTMLButtonElement;
    expect(createButton.disabled).toBe(true);
    setInput('new-run-goal', 'Ship the feature');
    expect((byTestId('create-run-button') as HTMLButtonElement).disabled).toBe(false);
    click('create-run-button');
    await settle();

    const post = calls.find((call) => call.url === '/api/v1/runs' && call.init?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      cardId: 10,
      projectId: 1,
      goal: 'Ship the feature',
    });
    expect((post?.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();

    // The run appears (auto-selected) with draft controls.
    expect(byTestId('run-50')).not.toBeNull();
    expect(text('run-state-50')).toBe('Draft');
    expect(byTestId('run-detail')).not.toBeNull();
    expect(text('run-detail-state')).toBe('Draft');
    expect(byTestId('start-planning')).not.toBeNull();
    expect(byTestId('cancel-run')).not.toBeNull();
  });

  it('picks the highest plan revision when revisions arrive out of order', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 5 }), {
      planRevisions: [
        planRevision({
          id: 101,
          runId: 50,
          revision: 2,
          frozen: true,
          frozenAt: '2026-06-01T12:01:00.000Z',
        }),
        planRevision({ id: 100, runId: 50, revision: 1 }),
      ],
    });
    await openCard(10);
    expect(byTestId('approve-plan')).not.toBeNull();
  });

  it('switches the detail when another run is selected (render gate)', async () => {
    seedRun(10, run({ id: 50, goal: 'First goal' }));
    seedRun(10, run({ id: 51, goal: 'Second goal' }));
    await openCard(10);
    // Auto-select picks the LATEST run (51).
    expect(text('run-detail-state')).toBe('Draft');
    expect(byTestId('run-51')?.className).toContain('run-selected');
    click('run-50');
    await settle();
    expect(byTestId('run-detail')).not.toBeNull();
    expect(byTestId('run-50')?.className).toContain('run-selected');
    // The detail shows run 50's goal (the list gate + detail gate hold).
    expect(container.textContent).toContain('First goal');
  });

  it('shows the inline load error when the runs list fails', async () => {
    state.failures = { '/api/v1/runs': 500 };
    await openCard(10);
    expect(byTestId('runs-load-error')).not.toBeNull();
    expect(text('runs-load-error')).toContain('simulated server failure');
  });

  it.each([
    ['/api/v1/runs?cardId=10', 'Failed to load runs'],
    ['/api/v1/runs/50', 'Failed to load the run'],
  ])('uses a safe fallback when reading %s rejects without an Error', async (target, message) => {
    seedRun(10, run({ id: 50 }));
    const fetchRoute = routeFetch();
    vi.stubGlobal('fetch', (input: unknown, init?: RequestInit): Promise<Response> => {
      if (String(input) === target) {
        const response = new Response();
        vi.spyOn(response, 'json').mockRejectedValue('bad body');
        return Promise.resolve(response);
      }
      return fetchRoute(input, init);
    });

    await openCard(10);

    expect(text('runs-load-error')).toContain(message);
    expect(byTestId('run-detail')).toBeNull();
  });

  it('displays a failed detail load while keeping the run list available', async () => {
    seedRun(10, run({ id: 50 }));
    state.eventPages = [
      {
        events: [
          {
            seq: 1,
            eventId: 'evt-p04b',
            type: 'run.transitioned',
            version: 1,
            occurredAt: '2026-06-01T12:00:00.000Z',
            actor: 'owner',
            payload: { runId: 50 },
          },
        ],
        nextCursor: 1,
      },
    ];
    state.failures = { '/api/v1/runs/50': 500 };
    await openCard(10);

    expect(text('runs-load-error')).toContain('simulated server failure');
    expect(byTestId('run-50')).not.toBeNull();
    expect(byTestId('run-detail')).toBeNull();
  });

  it('shows the unreachable message when the network fails', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).startsWith('/api/v1/runs?')) {
        throw new Error('network down');
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    await openCard(10);
    expect(text('runs-load-error')).toContain(UNREACHABLE_MESSAGE);
  });

  it('falls back to the status code for a non-JSON error body', async () => {
    state.nonJsonFailures = { '/api/v1/runs': 502 };
    await openCard(10);
    expect(text('runs-load-error')).toContain('API returned 502');
  });
});

describe('runs panel — planner flow', () => {
  it('runs the planner flow and shows the plan with decision controls', async () => {
    await openCard(10);
    setInput('new-run-goal', 'Ship the feature');
    click('create-run-button');
    await settle();
    click('start-planning');
    await settle();

    const planCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/plan' && call.init?.method === 'POST',
    );
    expect(planCall).toBeDefined();
    expect(JSON.parse(String(planCall?.init?.body))).toEqual({ expectedStateVersion: 1 });

    expect(text('run-detail-state')).toBe('Awaiting plan approval');
    expect(byTestId('plan-revision')).not.toBeNull();
    expect(text('plan-step-0')).toContain('files');
    expect(text('plan-step-0')).toContain('src/feature.ts');
    expect(byTestId('approve-plan')).not.toBeNull();
    expect(byTestId('reject-plan')).not.toBeNull();
    expect(byTestId('reject-terminate-plan')).not.toBeNull();
  });

  it('sends the local-only flag when the checkbox is checked', async () => {
    await openCard(10);
    setInput('new-run-goal', 'Ship the feature');
    click('create-run-button');
    await settle();
    setCheckbox('run-local-only');
    click('start-planning');
    await settle();
    const planCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/plan' && call.init?.method === 'POST',
    );
    expect(JSON.parse(String(planCall?.init?.body))).toEqual({
      expectedStateVersion: 1,
      localOnly: true,
    });
  });

  it('reports a provider failure inline (an outcome, not a throw)', async () => {
    state.planOutcome = 'failed';
    await openCard(10);
    setInput('new-run-goal', 'Ship the feature');
    click('create-run-button');
    await settle();
    click('start-planning');
    await settle();

    expect(text('run-detail-state')).toBe('Failed');
    expect(byTestId('run-provider-failure')).not.toBeNull();
    expect(text('run-provider-failure')).toContain('endpoint authentication failed (HTTP 401)');
    // Terminal: no cancel, terminal hint shown.
    expect(byTestId('cancel-run')).toBeNull();
    expect(text('run-terminal')).toContain('failed');
  });

  it('keeps the provider failure reason when the failed run is reopened (F3 review P3, gap 12)', async () => {
    state.planOutcome = 'failed';
    seedRun(10, run({ id: 50, state: 'draft', stateVersion: 1, goal: 'Ship the feature' }));
    seedRun(10, run({ id: 51, state: 'draft', stateVersion: 1, goal: 'Other run' }));
    await openCard(10);
    // Auto-select picks the latest run (51); select run 50 and fail it.
    click('run-50');
    await settle();
    click('start-planning');
    await settle();
    expect(text('run-detail-state')).toBe('Failed');
    expect(text('run-provider-failure')).toContain('endpoint authentication failed (HTTP 401)');

    // Switch to run 51, then BACK to the failed run 50: the reason must
    // still show — it is persisted server-side on the detail, NOT held
    // in component state that a reselect would drop (the old behaviour).
    click('run-51');
    await settle();
    expect(byTestId('run-provider-failure')).toBeNull();
    click('run-50');
    await settle();
    expect(text('run-detail-state')).toBe('Failed');
    expect(text('run-provider-failure')).toContain('endpoint authentication failed (HTTP 401)');
  });

  it('offers the Replan control for a run in the planning state', async () => {
    seedRun(10, run({ id: 50, state: 'planning', stateVersion: 2 }));
    await openCard(10);
    const replanButton = byTestId('start-planning');
    expect(replanButton).not.toBeNull();
    expect(replanButton?.textContent).toBe('Replan');
    click('start-planning');
    await settle();
    const planCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/plan' && call.init?.method === 'POST',
    );
    expect(JSON.parse(String(planCall?.init?.body))).toEqual({ expectedStateVersion: 2 });
  });

  it('renders no decision controls when awaiting approval without a revision', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 3 }));
    await openCard(10);
    expect(byTestId('approve-plan')).toBeNull();
    expect(byTestId('plan-revision')).toBeNull();
  });
});

describe('runs panel — command approvals (F4.7a)', () => {
  /** Seed a run awaiting command approval with a pending display snapshot. */
  async function seedAwaitingCommand(approval?: CommandApprovalRecord): Promise<void> {
    seedRun(10, run({ id: 50, state: 'awaiting_command_approval', stateVersion: 4 }), {
      planRevisions: [planRevision({ frozen: true, frozenAt: '2026-06-01T12:00:00.000Z' })],
      pendingCommand: approval ?? commandApproval(),
    });
    await openCard(10);
  }

  it('renders the resolved command display + the containment-unavailable alert (M0-04)', async () => {
    await seedAwaitingCommand();
    expect(text('command-approval-heading')).toContain('Command approval');
    expect(text('command-id')).toBe('cmd-1');
    expect(text('command-executable')).toContain('/workspace/run-1/node_modules/.bin/tool');
    expect(text('command-arguments')).toBe('--flag value');
    expect(text('command-working-directory')).toContain('/workspace/run-1');
    expect(text('command-purpose')).toBe('Run the test suite');
    expect(text('command-access-effects')).toContain('Writes inside the run workspace');
    // Fail closed: containment unavailable -> the pause state is surfaced.
    expect(byTestId('command-containment-unavailable')).not.toBeNull();
    expect(text('command-containment-reason')).toContain('no verified containment adapter');
  });

  it('renders empty/sparse fields + available containment (no alert) + planned divergence', async () => {
    await seedAwaitingCommand(
      commandApproval({
        display: resolvedDisplay({
          purpose: null,
          arguments: [],
          accessEffects: [],
          containmentStatus: {
            mode: 'contained',
            available: true,
            reason: null,
            capabilities: [{ id: 'process.containment', status: 'supported' }],
          },
        }),
      }),
    );
    expect(text('command-arguments')).toBe('(none)');
    expect(byTestId('command-purpose')).toBeNull();
    expect(byTestId('command-access-effects')).toBeNull();
    // Containment available -> no pause alert.
    expect(byTestId('command-containment-unavailable')).toBeNull();
    // The resolved executable / wd differ from the planned ones -> shown.
    expect(text('command-planned-executable')).toContain('planned: tool');
    expect(text('command-planned-wd')).toContain('planned: .');
  });

  it('Approve sends a command grant bound to the EXACT displayed payload', async () => {
    await seedAwaitingCommand();
    click('approve-command');
    await settle();
    const decisionCall = calls.find(
      (call) =>
        call.url === '/api/v1/runs/50/decisions' &&
        call.init?.method === 'POST' &&
        JSON.parse(String(call.init.body)).kind === 'command',
    );
    expect(decisionCall).toBeDefined();
    expect(JSON.parse(String(decisionCall?.init?.body))).toEqual({
      kind: 'command',
      decision: 'grant',
      expectedRunVersion: 4,
      targetPlanRevision: 1,
      grant: {
        commandId: 'cmd-1',
        executable: '/workspace/run-1/node_modules/.bin/tool',
        arguments: ['--flag', 'value'],
        workingDirectory: '/workspace/run-1',
        effectivePolicy: 'contained',
      },
    });
    // The grant resolves the blocker -> executing + the approval surface
    // unmounts (the pending command is gone).
    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('command-approvals')).toBeNull();
  });

  it('Deny resumes the run without the command', async () => {
    await seedAwaitingCommand();
    click('deny-command');
    await settle();
    const decisionCall = calls.find(
      (call) =>
        call.url === '/api/v1/runs/50/decisions' &&
        call.init?.method === 'POST' &&
        JSON.parse(String(call.init.body)).decision === 'deny',
    );
    expect(decisionCall).toBeDefined();
    expect(JSON.parse(String(decisionCall?.init?.body))).toEqual({
      kind: 'command',
      decision: 'deny',
      expectedRunVersion: 4,
    });
    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('command-approvals')).toBeNull();
  });
});

describe('runs panel — post-grant execute surface (F4)', () => {
  /** Seed an EXECUTING run whose detail carries granted-but-unclaimed commands. */
  async function seedExecutingWithPending(approvals: CommandApprovalRecord[]): Promise<void> {
    seedRun(10, run({ id: 50, state: 'executing', stateVersion: 4 }), {
      pendingExecution: approvals,
    });
    await openCard(10);
  }

  const granted = (display?: ResolvedCommandDisplay): CommandApprovalRecord =>
    commandApproval({
      status: 'granted',
      resolvedAt: '2026-06-02T12:05:00.000Z',
      ...(display === undefined ? {} : { display }),
    });

  it('renders the granted command display + Execute posts to the execute route (K4)', async () => {
    await seedExecutingWithPending([granted()]);
    expect(text('pending-execution-heading')).toContain('Granted');
    expect(text('pending-execution-executable')).toContain(
      '/workspace/run-1/node_modules/.bin/tool',
    );
    expect(text('pending-execution-arguments')).toBe('--flag value');
    expect(text('pending-execution-working-directory')).toContain('/workspace/run-1');
    expect(text('pending-execution-purpose')).toBe('Run the test suite');
    // Fail closed (M0-04): containment unavailable -> the refusal state shows.
    expect(byTestId('pending-execution-containment-unavailable')).not.toBeNull();
    expect(text('pending-execution-containment-reason')).toContain(
      'no verified containment adapter',
    );

    click('execute-command-cmd-1');
    await settle();
    const execCall = calls.find(
      (call) =>
        call.url === '/api/v1/runs/50/commands/cmd-1/execute' && call.init?.method === 'POST',
    );
    expect(execCall).toBeDefined();
    expect(JSON.parse(String(execCall?.init?.body))).toEqual({});
    expect((execCall?.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
  });

  it('renders empty/sparse fields + available containment (no alert)', async () => {
    await seedExecutingWithPending([
      granted(
        resolvedDisplay({
          purpose: null,
          arguments: [],
          containmentStatus: {
            mode: 'contained',
            available: true,
            reason: null,
            capabilities: [{ id: 'process.containment', status: 'supported' }],
          },
        }),
      ),
    ]);
    expect(text('pending-execution-arguments')).toBe('(none)');
    expect(byTestId('pending-execution-purpose')).toBeNull();
    // Containment available -> no pause alert.
    expect(byTestId('pending-execution-containment-unavailable')).toBeNull();
  });

  it('surfaces the containment alert without a reason', async () => {
    await seedExecutingWithPending([
      granted(
        resolvedDisplay({
          containmentStatus: {
            mode: 'contained',
            available: false,
            reason: null,
            capabilities: [],
          },
        }),
      ),
    ]);
    expect(byTestId('pending-execution-containment-unavailable')).not.toBeNull();
    expect(byTestId('pending-execution-containment-reason')).toBeNull();
  });

  it('renders effective-access summary lines and blocking reason before approval', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_command_approval', stateVersion: 4 }), {
      pendingCommand: commandApproval({
        display: resolvedDisplay({
          effectiveAccess: {
            status: 'paused',
            policy: {
              accessMode: 'workspace',
              approval: 'request-confirmation',
              containment: 'contained',
            },
            requiresReview: true,
            reasons: ['requested OS containment boundary is missing'],
            summary: {
              requested:
                'Requested: workspace / approvals=request-confirmation / containment=contained',
              effective:
                'Effective: workspace / approvals=request-confirmation / containment=contained (paused)',
              verifiedOnThisMachine: 'Verified on this machine: containment=unavailable on win32',
            },
          },
        }),
      }),
    });
    await openCard(10);
    expect(byTestId('command-effective-requested')?.textContent).toContain('Requested: workspace');
    expect(byTestId('command-effective-effective')?.textContent).toContain('(paused)');
    expect(byTestId('command-effective-verified')?.textContent).toContain(
      'containment=unavailable',
    );
    expect(byTestId('command-effective-blocking')?.textContent).toContain(
      'requested OS containment boundary is missing',
    );
    expect(byTestId('command-effective-review')).not.toBeNull();
  });

  it('renders legacy fallback when effectiveAccess is absent', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_command_approval', stateVersion: 4 }), {
      pendingCommand: commandApproval(),
    });
    await openCard(10);
    expect(byTestId('command-effective-access-legacy')).not.toBeNull();
  });

  it('does not render while the run is not executing (the approval card shows instead)', async () => {
    // The follow-up-control rule: in awaiting_command_approval the
    // CommandApprovals card is what renders; the execute surface is gated
    // on `executing` and must stay hidden even if pendingExecution were
    // present (the server omits it in this state anyway).
    seedRun(10, run({ id: 50, state: 'awaiting_command_approval', stateVersion: 4 }), {
      pendingCommand: commandApproval(),
      pendingExecution: [granted()],
    });
    await openCard(10);
    expect(byTestId('command-approvals')).not.toBeNull();
    expect(byTestId('pending-execution')).toBeNull();
  });

  it('does not render when executing with no granted commands', async () => {
    seedRun(10, run({ id: 50, state: 'executing', stateVersion: 4 }), {
      pendingExecution: [],
    });
    await openCard(10);
    expect(byTestId('pending-execution')).toBeNull();
  });
});

describe('runs panel — decisions', () => {
  /** Drive a seeded run to awaiting_plan_approval with revision 1. */
  async function seedAwaitingApproval(): Promise<void> {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 3 }), {
      planRevisions: [planRevision()],
    });
    await openCard(10);
  }

  it('approve freezes the revision and moves the run to executing', async () => {
    await seedAwaitingApproval();
    click('approve-plan');
    await settle();

    const decisionCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/decisions' && call.init?.method === 'POST',
    );
    expect(decisionCall).toBeDefined();
    expect(JSON.parse(String(decisionCall?.init?.body))).toEqual({
      kind: 'plan',
      decision: 'approve',
      expectedRunVersion: 3,
      targetPlanRevision: 1,
    });

    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('plan-frozen')).not.toBeNull();
    expect(text('plan-frozen')).toContain('frozen');
    // Decision controls are gone; cancel remains.
    expect(byTestId('approve-plan')).toBeNull();
    expect(byTestId('cancel-run')).not.toBeNull();
  });

  it('reject returns to planning; a new revision can then be approved', async () => {
    await seedAwaitingApproval();
    click('reject-plan');
    await settle();

    const rejectCall = calls.find(
      (call) =>
        call.url === '/api/v1/runs/50/decisions' &&
        call.init?.method === 'POST' &&
        JSON.parse(String(call.init.body)).decision === 'reject',
    );
    expect(rejectCall).toBeDefined();
    expect(text('run-detail-state')).toBe('Planning');

    // Replan: the panel sends the UPDATED expected version.
    click('start-planning');
    await settle();
    const replanCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/plan' && call.init?.method === 'POST',
    );
    expect(JSON.parse(String(replanCall?.init?.body))).toEqual({ expectedStateVersion: 4 });

    // Revision 2 now; approve it.
    expect(text('plan-revision')).toContain('Plan revision 2');
    click('approve-plan');
    await settle();
    expect(text('run-detail-state')).toBe('Executing');
    const approveCall = calls.find(
      (call) =>
        call.url === '/api/v1/runs/50/decisions' &&
        call.init?.method === 'POST' &&
        JSON.parse(String(call.init.body)).decision === 'approve',
    );
    expect(JSON.parse(String(approveCall?.init?.body))).toMatchObject({ targetPlanRevision: 2 });
  });

  it('reject-terminate rejects the run (terminal)', async () => {
    await seedAwaitingApproval();
    click('reject-terminate-plan');
    await settle();
    expect(text('run-detail-state')).toBe('Rejected');
    expect(byTestId('cancel-run')).toBeNull();
    expect(text('run-terminal')).toContain('rejected');
  });

  it('renders commands + reason-less steps in the plan display', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 3 }), {
      planRevisions: [
        planRevision({
          steps: [
            {
              kind: 'read',
              changes: [],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: '',
            },
          ],
          commands: [
            { id: 'cmd-1', executable: 'npm', arguments: ['test'], workingDirectory: '.' },
          ],
        }),
      ],
    });
    await openCard(10);
    expect(text('plan-step-0')).toContain('read');
    expect(text('plan-step-0')).not.toContain(' — ');
    expect(byTestId('plan-commands')).not.toBeNull();
    expect(text('plan-commands')).toContain('npm');
  });

  it('shows the FULL plan on the approval screen — move destinations, command arguments, roles, read scope (F3 review P2, gap 11)', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 3 }), {
      planRevisions: [
        planRevision({
          steps: [
            {
              kind: 'files',
              changes: [
                { operation: 'move', path: 'src/old.ts', destination: 'src/new.ts' },
                { operation: 'create', path: 'src/added.ts' },
              ],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'reorganize',
            },
          ],
          roleAssignments: {
            coordinator: 'local',
            worker: 'worker-alias',
            reviewer: 'reviewer-alt',
          },
          readScope: ['src/', 'docs/'],
          commands: [
            {
              id: 'cmd-1',
              executable: 'npm',
              arguments: ['test', '--watch'],
              workingDirectory: '.',
            },
          ],
        }),
      ],
    });
    await openCard(10);
    // The move's DESTINATION shows (source -> destination), not just the source.
    expect(text('plan-step-0')).toContain('src/old.ts → src/new.ts');
    // The command's ARGUMENTS show, not just the executable name.
    expect(text('plan-commands')).toContain('npm test --watch');
    // Role assignments show.
    expect(byTestId('plan-roles')).not.toBeNull();
    expect(text('plan-roles')).toContain('worker-alias');
    expect(text('plan-roles')).toContain('reviewer-alt');
    // Read scope shows.
    expect(byTestId('plan-read-scope')).not.toBeNull();
    expect(text('plan-read-scope')).toContain('src/');
    expect(text('plan-read-scope')).toContain('docs/');
  });

  it('surfaces decision errors in the strip and retries the SAME key (K4/K8)', async () => {
    await seedAwaitingApproval();
    let failFirst = true;
    const keys: Array<string | undefined> = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input) === '/api/v1/runs/50/decisions' && init?.method === 'POST') {
        keys.push((init?.headers as Record<string, string> | undefined)?.['idempotency-key']);
        if (failFirst) {
          failFirst = false;
          return envelope(503, {
            code: 'transient_failure',
            message: 'simulated transient failure',
            correlationId: 'corr-runs-1',
            retryable: true,
          });
        }
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    click('approve-plan');
    await settle();

    expect(text('error-strip')).toContain('simulated transient failure');
    expect(text('error-strip')).toContain('transient_failure');
    click('retry-mutation');
    await settle();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('error-strip')).toBeNull();
  });

  it('disables decision controls while a mutation is in flight (K2)', async () => {
    await seedAwaitingApproval();
    state.deferDecisionFor = 50;
    click('approve-plan');
    await flush();
    const approveButton = byTestId('approve-plan') as HTMLButtonElement | null;
    expect(approveButton).not.toBeNull();
    expect(approveButton?.disabled).toBe(true);
    expect(approveButton?.textContent).toContain('Working');
    // Resolve the deferred decision.
    const resolvers = pendingDecisionResolvers;
    pendingDecisionResolvers = [];
    await act(async () => {
      for (const resolve of resolvers) {
        resolve();
      }
      await Promise.resolve();
    });
    await settle();
    expect((byTestId('approve-plan') as HTMLButtonElement | null)?.disabled ?? false).toBe(false);
  });
});

describe('runs panel — questions, cancel, resume', () => {
  it('answers a blocking question (once-only flow)', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_answer', stateVersion: 5 }), {
      questions: [
        {
          id: 200,
          runId: 50,
          planRevisionId: 100,
          question: 'Which database should I use?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    });
    await openCard(10);
    expect(byTestId('question-controls')).not.toBeNull();
    expect(text('open-question')).toBe('Which database should I use?');

    const answerButton = byTestId('answer-question') as HTMLButtonElement;
    expect(answerButton.disabled).toBe(true);
    setInput('run-answer', 'SQLite');
    expect((byTestId('answer-question') as HTMLButtonElement).disabled).toBe(false);
    click('answer-question');
    await settle();

    const answerCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/questions/200/answer' && call.init?.method === 'POST',
    );
    expect(answerCall).toBeDefined();
    expect(JSON.parse(String(answerCall?.init?.body))).toEqual({
      answer: 'SQLite',
      expectedStateVersion: 5,
    });
    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('question-controls')).toBeNull();
  });

  it('restores the answer draft for the open question after leaving and returning', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_answer', stateVersion: 5 }), {
      questions: [
        {
          id: 200,
          runId: 50,
          planRevisionId: 100,
          question: 'Which database should I use?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    });
    await openCard(10);
    setInput('run-answer', 'Partial answer');
    click('back-to-board');
    await settle();
    click('card-10');
    await settle();
    expect((byTestId('run-answer') as HTMLInputElement).value).toBe('Partial answer');
  });

  it('clears the submitted goal draft after a successful create, preserving it on failure', async () => {
    await openCard(10);
    setInput('new-run-goal', 'Ship it');
    click('create-run-button');
    await settle();
    click('back-to-board');
    await settle();
    click('card-10');
    await settle();
    expect((byTestId('new-run-goal') as HTMLInputElement).value).toBe('');
  });

  it('clears a padded goal draft after a successful create', async () => {
    await openCard(10);
    setInput('new-run-goal', '  Ship it  ');
    click('create-run-button');
    await settle();
    click('back-to-board');
    await settle();
    click('card-10');
    await settle();
    expect((byTestId('new-run-goal') as HTMLInputElement).value).toBe('');
  });

  it('preserves the answer draft when answering fails', async () => {
    state.failures = { '/api/v1/runs/50/questions/200/answer': 500 };
    seedRun(10, run({ id: 50, state: 'awaiting_answer', stateVersion: 5 }), {
      questions: [
        {
          id: 200,
          runId: 50,
          planRevisionId: 100,
          question: 'Which DB?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    });
    await openCard(10);
    setInput('run-answer', 'Keep me');
    click('answer-question');
    await settle();
    click('back-to-board');
    await settle();
    click('card-10');
    await settle();
    expect((byTestId('run-answer') as HTMLInputElement).value).toBe('Keep me');
  });

  it('clears the answered draft after a successful answer, then stays cleared on return', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_answer', stateVersion: 5 }), {
      questions: [
        {
          id: 200,
          runId: 50,
          planRevisionId: 100,
          question: 'Which DB?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    });
    await openCard(10);
    setInput('run-answer', 'SQLite');
    click('answer-question');
    await settle();
    click('back-to-board');
    await settle();
    click('card-10');
    await settle();
    expect(byTestId('question-controls')).toBeNull();
  });

  it('shows an open question read-only when the run awaits approval', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_plan_approval', stateVersion: 3 }), {
      questions: [
        {
          id: 200,
          runId: 50,
          planRevisionId: 100,
          question: 'Side question?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    });
    await openCard(10);
    expect(byTestId('open-question-readonly')).not.toBeNull();
    expect(text('open-question')).toBe('Side question?');
    expect(byTestId('question-controls')).toBeNull();
  });

  it('renders no question controls when awaiting_answer has no open question', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_answer', stateVersion: 5 }));
    await openCard(10);
    expect(byTestId('question-controls')).toBeNull();
    expect(byTestId('cancel-run')).not.toBeNull();
  });

  it('cancels a run (terminal)', async () => {
    seedRun(10, run({ id: 50, state: 'executing', stateVersion: 4 }));
    await openCard(10);
    click('cancel-run');
    await settle();
    const cancelCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/cancel' && call.init?.method === 'POST',
    );
    expect(cancelCall).toBeDefined();
    expect(JSON.parse(String(cancelCall?.init?.body))).toEqual({ expectedStateVersion: 4 });
    expect(text('run-detail-state')).toBe('Cancelled');
    expect(byTestId('cancel-run')).toBeNull();
    expect(text('run-terminal')).toContain('cancelled');
  });

  it('resumes a paused run to its recorded resume state', async () => {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'executing',
        resumeReason: 'sustained tool activity checkpoint',
      }),
    );
    await openCard(10);
    expect(byTestId('run-resume-reason')).not.toBeNull();
    expect(text('run-resume-reason')).toContain('sustained tool activity checkpoint');
    click('resume-run');
    await settle();
    const resumeCall = calls.find(
      (call) => call.url === '/api/v1/runs/50/resume' && call.init?.method === 'POST',
    );
    expect(resumeCall).toBeDefined();
    expect(text('run-detail-state')).toBe('Executing');
    expect(byTestId('resume-run')).toBeNull();
  });

  it('hides the resume reason line for a paused run without one', async () => {
    seedRun(10, run({ id: 50, state: 'paused', stateVersion: 6 }));
    await openCard(10);
    expect(byTestId('run-resume-reason')).toBeNull();
    expect(byTestId('resume-run')).not.toBeNull();
  });

  it('shows the pause reason when a legacy run has no resume destination', async () => {
    seedRun(
      10,
      run({ id: 50, state: 'paused', stateVersion: 6, resumeReason: 'Provider offline' }),
    );
    await openCard(10);

    expect(text('run-resume-reason')).toContain('Provider offline (resume to unknown)');
  });
});

describe('runs panel — event-driven refresh (A7) + stale guards (K3)', () => {
  const eventPage = {
    events: [
      {
        seq: 1,
        eventId: 'evt-1',
        type: 'run.transitioned',
        version: 1,
        occurredAt: '2026-06-01T12:00:00.000Z',
        actor: 'owner',
        payload: { runId: 50 },
      },
    ],
    nextCursor: 1,
  };

  it('refetches the run detail when an event arrives', async () => {
    seedRun(10, run({ id: 50, state: 'executing', stateVersion: 4 }));
    state.eventPages = [eventPage];
    await openCard(10);
    const detailCallsBefore = calls.filter((call) => call.url === '/api/v1/runs/50').length;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    const detailCallsAfter = calls.filter((call) => call.url === '/api/v1/runs/50').length;
    expect(detailCallsAfter).toBeGreaterThan(detailCallsBefore);
  });

  it('discards a stale run list when a newer load superseded it (K3)', async () => {
    seedRun(10, run({ id: 50, goal: 'Card ten run' }));
    state.deferRunsFor = 10;
    state.eventPages = [eventPage];
    renderBoard();
    await settle();
    // Open card 10: its run list load (#1, generation 1) is deferred.
    click('card-10');
    await flush();
    // An event-driven refresh bumps the tick -> a SECOND list load
    // (#2, generation 2) starts while #1 is still pending.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect(pendingRunResolvers).toHaveLength(2);
    // The STALE load (#1) lands first: it must be discarded.
    const staleResolve = pendingRunResolvers.shift();
    await act(async () => {
      staleResolve?.([run({ id: 52, cardId: 10, goal: 'Stale run' })]);
      await Promise.resolve();
    });
    await settle();
    expect(pendingRunResolvers).toHaveLength(1);
    expect(byTestId('run-52')).toBeNull();
    // The current load (#2) lands: its (empty) list applies.
    const currentResolve = pendingRunResolvers.shift();
    await act(async () => {
      currentResolve?.([]);
      await Promise.resolve();
    });
    await settle();
    expect(pendingRunResolvers).toHaveLength(0);
    expect(byTestId('run-52')).toBeNull();
    expect(byTestId('no-runs')).not.toBeNull();
  });
});

describe('runs panel — cycle-cap options (F5-2)', () => {
  function capOptions(partial: Partial<CycleCapOptions> = {}): CycleCapOptions {
    return {
      available: true,
      runId: 50,
      runState: 'paused',
      // P2-2: the confirmation carries its own run version — the decision
      // surface binds consent + the mutation to THIS confirmation.
      runStateVersion: 6,
      proposal: { id: 'prop-1', status: 'under_review', proposalDigest: 'digest-abc' },
      consumed: 4,
      baseBudget: 4,
      cycleExtension: 0,
      effectiveBudget: 4,
      flowIssue: null,
      review: {
        id: 1,
        outcome: 'changes_requested',
        verified: true,
        findings: [
          { severity: 'warning', message: 'naming could mislead', evidenceRef: 'check 1' },
        ],
        limitations: 'integration checks were not run',
        suggestedCorrections: null,
      },
      failedChecks: [],
      skippedChecks: [],
      decisions: [],
      ...partial,
    };
  }

  async function seedCapPaused(options?: Partial<CycleCapOptions>): Promise<void> {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'awaiting_plan_approval',
        resumeReason: 'review-cycle budget exhausted — cycle-cap pause',
        cycleExtension: options?.cycleExtension ?? 0,
      }),
    );
    state.cycleCapByRun = { 50: capOptions(options) };
    await openCard(10);
  }

  function cycleDecisionCall(): { url: string; init: RequestInit | undefined } | undefined {
    return calls.find(
      (call) => call.url === '/api/v1/runs/50/cycle-decisions' && call.init?.method === 'POST',
    );
  }

  it('shows the confirmation content + the three options at a cap pause', async () => {
    await seedCapPaused();
    expect(byTestId('cycle-cap-panel')).not.toBeNull();
    expect(text('cycle-cap-budget')).toContain('4 of 4');
    expect(text('cycle-cap-digest')).toContain('digest-abc');
    expect(text('cycle-finding-0')).toContain('[warning] naming could mislead');
    expect(text('cycle-finding-0')).toContain('(check 1)');
    expect(text('cycle-cap-limitations')).toContain('integration checks were not run');
    // The three options (ADR 0008) are keyboard-accessible semantic
    // buttons (K6) + the labeled consent checkbox.
    expect(byTestId('cycle-continue-button')).not.toBeNull();
    expect(byTestId('cycle-reject-button')).not.toBeNull();
    expect(byTestId('cycle-accept-unresolved-button')).not.toBeNull();
    expect(byTestId('cycle-consent-checkbox')).not.toBeNull();
    // The generic Resume control stays available (additive surface).
    expect(byTestId('resume-run')).not.toBeNull();
  });

  it('shows the failed + skipped checks in the confirmation', async () => {
    await seedCapPaused({
      failedChecks: [checkRecord({ checkKind: 'lint', observedStatus: 'failed' })],
      skippedChecks: [checkRecord({ checkKind: 'e2e', observedStatus: 'skipped', id: 2 })],
    });
    expect(text('cycle-cap-failed-checks')).toContain('lint (failed)');
    expect(text('cycle-cap-skipped-checks')).toContain('e2e (skipped)');
  });

  it('shows the counted continuation in the budget line', async () => {
    await seedCapPaused({ cycleExtension: 1, effectiveBudget: 5 });
    expect(text('cycle-cap-budget')).toContain('4 of 5');
    expect(text('cycle-cap-budget')).toContain('base 4 + 1 counted continuation');
  });

  it('gates accept-unresolved behind the explicit consent checkbox', async () => {
    await seedCapPaused();
    const accept = byTestId('cycle-accept-unresolved-button') as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    setCheckbox('cycle-consent-checkbox');
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(false);
    setCheckbox('cycle-consent-checkbox');
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('continue posts the digest-bound decision and resumes the run', async () => {
    await seedCapPaused();
    click('cycle-continue-button');
    await settle();
    const call = cycleDecisionCall();
    expect(call).toBeDefined();
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      decision: 'continue',
      targetDigest: 'digest-abc',
      expectedRunVersion: 6,
    });
    expect((call?.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
    expect((call?.init?.headers as Record<string, string>)['x-csrf-token']).toBeDefined();
    expect(text('run-detail-state')).toBe('Executing');
  });

  it('reject posts the digest-bound decision and terminates the run', async () => {
    await seedCapPaused();
    click('cycle-reject-button');
    await settle();
    const call = cycleDecisionCall();
    expect(call).toBeDefined();
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      decision: 'reject',
      targetDigest: 'digest-abc',
      expectedRunVersion: 6,
    });
    expect(text('run-detail-state')).toBe('Rejected');
  });

  it('accept-unresolved posts the consent decision with the persisted reason', async () => {
    await seedCapPaused();
    setCheckbox('cycle-consent-checkbox');
    click('cycle-accept-unresolved-button');
    await settle();
    const call = cycleDecisionCall();
    expect(call).toBeDefined();
    const body = JSON.parse(String(call?.init?.body)) as {
      decision: string;
      targetDigest: string;
      expectedRunVersion: number;
      reason?: string;
    };
    expect(body.decision).toBe('accept-unresolved');
    expect(body.targetDigest).toBe('digest-abc');
    expect(body.expectedRunVersion).toBe(6);
    expect(body.reason).toContain('Explicit consent');
    expect(body.reason).toContain('digest-abc');
    expect(text('run-detail-state')).toBe('Accepted');
  });

  it('shows no options for a paused run that is not at the cap', async () => {
    seedRun(10, run({ id: 50, state: 'paused', stateVersion: 6 }));
    // No cycleCapByRun entry -> the router answers available: false.
    await openCard(10);
    expect(byTestId('cycle-cap-panel')).toBeNull();
    // The generic Resume control stays.
    expect(byTestId('resume-run')).not.toBeNull();
  });

  it('shows no options for a non-paused run (no cycle-cap fetch noise)', async () => {
    seedRun(10, run({ id: 50, state: 'executing', stateVersion: 4 }));
    await openCard(10);
    expect(byTestId('cycle-cap-panel')).toBeNull();
    const capCalls = calls.filter((call) => call.url === '/api/v1/runs/50/cycle-cap');
    expect(capCalls).toHaveLength(0);
  });

  it('degrades quietly when the cycle-cap options fetch fails (Resume stays)', async () => {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'awaiting_plan_approval',
        resumeReason: 'review-cycle budget exhausted',
      }),
    );
    state.failures = { '/api/v1/runs/50/cycle-cap': 500 };
    await openCard(10);
    // The quiet failure: no panel, no load error, the generic Resume
    // control stays available.
    expect(byTestId('cycle-cap-panel')).toBeNull();
    expect(byTestId('runs-load-error')).toBeNull();
    expect(byTestId('resume-run')).not.toBeNull();
  });

  it('renders the panel without the findings/checks sections when the server omits them', async () => {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'awaiting_plan_approval',
        resumeReason: 'review-cycle budget exhausted',
      }),
    );
    // A minimal options payload: no review, no failed/skipped checks, no
    // budget numbers — the optional-chain fallbacks render.
    state.cycleCapByRun = {
      50: {
        available: true,
        runId: 50,
        runState: 'paused',
        proposal: { id: 'prop-1', status: 'under_review', proposalDigest: 'digest-min' },
        review: null,
      },
    };
    await openCard(10);
    expect(byTestId('cycle-cap-panel')).not.toBeNull();
    expect(text('cycle-cap-digest')).toContain('digest-min');
    expect(text('cycle-cap-budget')).toContain('0 of 0');
    expect(byTestId('cycle-cap-findings')).toBeNull();
    expect(byTestId('cycle-cap-failed-checks')).toBeNull();
    expect(byTestId('cycle-cap-skipped-checks')).toBeNull();
    expect(byTestId('cycle-cap-limitations')).toBeNull();
    // The three options still render (the consent gate still applies).
    expect(byTestId('cycle-continue-button')).not.toBeNull();
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders a finding without an evidence reference', async () => {
    await seedCapPaused({
      review: {
        id: 1,
        outcome: 'changes_requested',
        verified: true,
        findings: [{ severity: 'error', message: 'no evidence ref here' }],
        limitations: null,
        suggestedCorrections: null,
      },
    });
    expect(text('cycle-finding-0')).toContain('[error] no evidence ref here');
    expect(text('cycle-finding-0')).not.toContain('(');
    // A null limitations summary renders no limitations line.
    expect(byTestId('cycle-cap-limitations')).toBeNull();
  });

  it('withholds the generic Resume control for a cycle-cap pause (P2-1)', async () => {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'awaiting_plan_approval',
        resumeReason: 'review-cycle budget exhausted — cycle-cap pause',
      }),
      { cycleCapPause: true },
    );
    state.cycleCapByRun = { 50: capOptions() };
    await openCard(10);
    // The cap pause exits only through a cycle decision — Resume is gone.
    expect(byTestId('cycle-cap-panel')).not.toBeNull();
    expect(byTestId('resume-run')).toBeNull();
  });

  it('withholds Resume for a cap pause even while the confirmation cannot be fetched (P2-1)', async () => {
    seedRun(
      10,
      run({
        id: 50,
        state: 'paused',
        stateVersion: 6,
        resumeState: 'awaiting_plan_approval',
        resumeReason: 'review-cycle budget exhausted — cycle-cap pause',
      }),
      { cycleCapPause: true },
    );
    state.failures = { '/api/v1/runs/50/cycle-cap': 500 };
    await openCard(10);
    // The quiet failure leaves no panel — and Resume stays WITHHELD (the
    // server's cycleCapPause classification governs, not the fetch).
    expect(byTestId('cycle-cap-panel')).toBeNull();
    expect(byTestId('resume-run')).toBeNull();
  });

  it('invalidates consent when a refresh replaces the confirmation for the same run (P2-2)', async () => {
    // Revision A: the run is paused at a cap pause (version 6, digest A).
    await seedCapPaused({
      proposal: { id: 'prop-A', status: 'under_review', proposalDigest: 'digest-A' },
    });
    // The operator consents to revision A.
    setCheckbox('cycle-consent-checkbox');
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(false);

    // Another session continued and reached a NEW cap: a refresh replaces
    // the confirmation in place (the same run, still paused — now version
    // 7, digest B). The event-driven refresh (A7) bumps the tick.
    state.runById[50] = {
      ...state.runById[50]!,
      run: { ...state.runById[50]!.run, stateVersion: 7 },
    };
    state.cycleCapByRun = {
      50: capOptions({
        runStateVersion: 7,
        proposal: { id: 'prop-B', status: 'under_review', proposalDigest: 'digest-B' },
      }),
    };
    state.eventPages = [
      {
        events: [
          {
            seq: 1,
            eventId: 'evt-1',
            type: 'run.transitioned',
            version: 1,
            occurredAt: '2026-06-01T12:00:00.000Z',
            actor: 'owner',
            payload: { runId: 50 },
          },
        ],
        nextCursor: 1,
      },
    ];
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();

    // The replacement confirmation is rendered (revision B) — and the OLD
    // checkmark no longer authorizes it: fresh consent is required.
    expect(text('cycle-cap-digest')).toContain('digest-B');
    const checkbox = byTestId('cycle-consent-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(true);

    // Fresh consent for revision B — and the request uses the version
    // belonging to THAT confirmation (7), not the stale one (6).
    setCheckbox('cycle-consent-checkbox');
    expect((byTestId('cycle-accept-unresolved-button') as HTMLButtonElement).disabled).toBe(false);
    click('cycle-accept-unresolved-button');
    await settle();
    const call = calls.find(
      (entry) => entry.url === '/api/v1/runs/50/cycle-decisions' && entry.init?.method === 'POST',
    );
    expect(call).toBeDefined();
    const body = JSON.parse(String(call?.init?.body)) as {
      decision: string;
      targetDigest: string;
      expectedRunVersion: number;
    };
    expect(body.decision).toBe('accept-unresolved');
    expect(body.targetDigest).toBe('digest-B');
    expect(body.expectedRunVersion).toBe(7);
  });
});

describe('runs-api wrappers (direct — endpoints without a panel control yet)', () => {
  let apiCalls: Array<{ url: string; init: RequestInit | undefined }>;

  beforeEach(() => {
    apiCalls = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      apiCalls.push({ url: String(input), init });
      return ok({ runs: [], question: { id: 1 }, run: run({ id: 1 }), duplicate: false });
    }) as unknown as typeof fetch);
  });

  it('askQuestion posts to the run questions endpoint with the idempotency key', async () => {
    await askQuestion('ask-key-1', 7, {
      planRevisionId: 3,
      question: 'Which one?',
      expectedStateVersion: 2,
    });
    const call = apiCalls[0]!;
    expect(call.url).toBe('/api/v1/runs/7/questions');
    expect(call.init?.method).toBe('POST');
    expect(JSON.parse(String(call.init?.body))).toEqual({
      planRevisionId: 3,
      question: 'Which one?',
      expectedStateVersion: 2,
    });
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('ask-key-1');
    expect(headers['x-csrf-token']).toBeDefined();
  });

  it('the remaining wrappers hit their endpoints', async () => {
    await listRuns(7);
    await getRun(7);
    await createRun('k1', { cardId: 7, projectId: 1, goal: 'g' });
    await planRun('k2', 7, { expectedStateVersion: 1 });
    await decide('k3', 7, { kind: 'plan', decision: 'approve', expectedRunVersion: 1 });
    await answerQuestion('k4', 7, 9, { answer: 'a', expectedStateVersion: 2 });
    await cancelRun('k5', 7, { expectedStateVersion: 3 });
    await resumeRun('k6', 7, { expectedStateVersion: 4 });
    const urls = apiCalls.map((call) => call.url);
    expect(urls).toEqual([
      '/api/v1/runs?cardId=7',
      '/api/v1/runs/7',
      '/api/v1/runs',
      '/api/v1/runs/7/plan',
      '/api/v1/runs/7/decisions',
      '/api/v1/runs/7/questions/9/answer',
      '/api/v1/runs/7/cancel',
      '/api/v1/runs/7/resume',
    ]);
    // Every mutation carried its caller-owned key.
    for (const call of apiCalls.slice(2)) {
      expect((call.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
    }
  });

  it('requestCommandApproval posts to the command approval endpoint', async () => {
    await requestCommandApproval('appr-key-1', 7, 'cmd-uuid-1', { expectedStateVersion: 2 });
    const call = apiCalls[0]!;
    expect(call.url).toBe('/api/v1/runs/7/commands/cmd-uuid-1/approval');
    expect(call.init?.method).toBe('POST');
    expect(JSON.parse(String(call.init?.body))).toEqual({ expectedStateVersion: 2 });
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('appr-key-1');
    expect(headers['x-csrf-token']).toBeDefined();
  });

  it('executeCommand posts to the command execute endpoint with the opt-in fields', async () => {
    await executeCommand('exec-key-1', 7, 'cmd-uuid-1', {
      unrestricted: true,
      riskAcknowledgment: 'I understand unrestricted execution has no workspace containment',
    });
    const call = apiCalls[0]!;
    expect(call.url).toBe('/api/v1/runs/7/commands/cmd-uuid-1/execute');
    expect(call.init?.method).toBe('POST');
    expect(JSON.parse(String(call.init?.body))).toEqual({
      unrestricted: true,
      riskAcknowledgment: 'I understand unrestricted execution has no workspace containment',
    });
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('exec-key-1');
    expect(headers['x-csrf-token']).toBeDefined();
  });

  it('decide forwards command-grant bindings in the decision body', async () => {
    await decide('grant-key-1', 7, {
      kind: 'command',
      decision: 'grant',
      expectedRunVersion: 4,
      grant: {
        commandId: 'cmd-uuid-1',
        executable: '/workspace/run-7/bin/tool',
        arguments: ['--flag', 'value'],
        workingDirectory: 'workspace',
        effectivePolicy: 'contained',
      },
    });
    const call = apiCalls[0]!;
    expect(call.url).toBe('/api/v1/runs/7/decisions');
    expect(call.init?.method).toBe('POST');
    expect(JSON.parse(String(call.init?.body))).toEqual({
      kind: 'command',
      decision: 'grant',
      expectedRunVersion: 4,
      grant: {
        commandId: 'cmd-uuid-1',
        executable: '/workspace/run-7/bin/tool',
        arguments: ['--flag', 'value'],
        workingDirectory: 'workspace',
        effectivePolicy: 'contained',
      },
    });
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('grant-key-1');
    expect(headers['x-csrf-token']).toBeDefined();
  });

  it('getCycleCap reads the cycle-cap endpoint; applyCycleDecision posts the digest-bound decision', async () => {
    await getCycleCap(7);
    await applyCycleDecision('cyc-key-1', 7, {
      decision: 'accept-unresolved',
      targetDigest: 'digest-7',
      expectedRunVersion: 2,
      reason: 'explicit consent',
    });
    expect(apiCalls[0]?.url).toBe('/api/v1/runs/7/cycle-cap');
    expect(apiCalls[0]?.init?.method).toBe('GET');
    const call = apiCalls[1]!;
    expect(call.url).toBe('/api/v1/runs/7/cycle-decisions');
    expect(call.init?.method).toBe('POST');
    expect(JSON.parse(String(call.init?.body))).toEqual({
      decision: 'accept-unresolved',
      targetDigest: 'digest-7',
      expectedRunVersion: 2,
      reason: 'explicit consent',
    });
    const headers = call.init?.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('cyc-key-1');
    expect(headers['x-csrf-token']).toBeDefined();
  });
});

function reviewSurfaceFor(runId: number, version: number, digest: string): ReviewSurfaceData {
  return {
    runId,
    state: 'awaiting_acceptance',
    stateVersion: version,
    revisions: [{ revision: 1, frozen: true, superseded: false, goal: 'g' }],
    latestProposal: {
      id: `p-${digest}`,
      status: 'proposed',
      proposalDigest: digest,
      analysisOnly: true,
      operations: [],
      checks: [],
      reviews: [],
      verifiedApproved: true,
      snapshotOperationId: null,
    },
    proposals: [
      {
        id: `p-${digest}`,
        status: 'proposed',
        proposalDigest: digest,
        analysisResult: 'analysis',
        analysisOnly: true,
        operations: [],
        checks: [],
        reviews: [],
      },
    ],
    openQuestions: [],
    cycle: { consumed: 1, effectiveBudget: 4, exhausted: false },
    reviewerAvailable: true,
    reviewerStatus: {
      state: 'available',
      attemptNumber: null,
      nextAttemptAt: null,
      failureCode: null,
      outageReason: null,
      priorFailures: [],
      authorizedAlternatives: [],
    },
    receipts: { decisions: [], checks: [] },
    eligibleActions: ['accept-analysis', 'reject-proposal'],
    readLink: `/api/v1/runs/${String(runId)}/review`,
  };
}

describe('runs panel � P04 parent refresh (two-tab stale)', () => {
  it('refresh through the parent reads only B, clears consent, then accepts B via parent handler', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_acceptance', stateVersion: 7 }));
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 7, 'digest-A') };
    await openCard(10);
    await settle();
    expect(text('review-digest')).toContain('digest-A');
    setCheckbox('review-accept-confirm');
    expect((byTestId('review-accept-analysis') as HTMLButtonElement).disabled).toBe(false);
    // Second tab replaces proposal: run version and surface move to B.
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 8, 'digest-B') };
    bumpRun(50, {});
    state.eventPages = [
      {
        events: [
          {
            seq: 1,
            eventId: 'evt-p04',
            type: 'run.transitioned',
            version: 1,
            occurredAt: '2026-06-01T12:00:00.000Z',
            actor: 'owner',
            payload: { runId: 50 },
          },
        ],
        nextCursor: 1,
      },
    ];
    const before = calls.length;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle(10);
    const reviewCalls = calls.slice(before).filter((c) => c.url.includes('/review'));
    expect(reviewCalls.length).toBeGreaterThan(0);
    expect(reviewCalls.every((c) => c.url.includes('expectedStateVersion=8'))).toBe(true);
    expect(text('review-digest')).toContain('digest-B');
    expect((byTestId('review-accept-confirm') as HTMLInputElement).checked).toBe(false);
    expect((byTestId('review-accept-analysis') as HTMLButtonElement).disabled).toBe(true);
    // Parent decision handler accepts the fresh B digest.
    setCheckbox('review-accept-confirm');
    click('review-accept-analysis');
    await settle(10);
    expect(
      calls.some((c) => c.url === '/api/v1/runs/50/acceptance' && c.init?.method === 'POST'),
    ).toBe(true);
    expect(text('run-state-50')).toContain('Accepted');
  });

  it('detail refresh failure keeps the current surface and does not fetch B', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_acceptance', stateVersion: 7 }));
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 7, 'digest-A') };
    await openCard(10);
    await settle();
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 8, 'digest-B') };
    bumpRun(50, {});
    state.eventPages = [
      {
        events: [
          {
            seq: 1,
            eventId: 'evt-p04b',
            type: 'run.transitioned',
            version: 1,
            occurredAt: '2026-06-01T12:00:00.000Z',
            actor: 'owner',
            payload: { runId: 50 },
          },
        ],
        nextCursor: 1,
      },
    ];
    state.failures = { '/api/v1/runs/50': 500 };
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle(10);
    expect(calls.filter((c) => c.url.includes('expectedStateVersion=8'))).toHaveLength(0);
    expect(text('review-digest')).toContain('digest-A');
  });
});

describe('runs panel � P04 parent decision handlers', () => {
  it('reject and rerun through the parent handlers bind the displayed digest', async () => {
    seedRun(10, run({ id: 50, state: 'reviewing', stateVersion: 7 }));
    state.reviewSurfaceByRun = {
      50: {
        ...reviewSurfaceFor(50, 7, 'digest-A'),
        eligibleActions: ['reject-proposal', 'rerun-review'],
      },
    };
    await openCard(10);
    await settle();
    click('review-rerun');
    await settle(10);
    expect(calls.some((c) => c.url === '/api/v1/runs/50/review' && c.init?.method === 'POST')).toBe(
      true,
    );
    click('review-reject-proposal');
    await settle(10);
    const decisionCall = calls.find(
      (c) => c.url === '/api/v1/runs/50/decisions' && c.init?.method === 'POST',
    );
    expect(decisionCall).toBeTruthy();
    expect(JSON.parse(String(decisionCall?.init?.body))).toMatchObject({
      kind: 'acceptance',
      decision: 'reject',
      targetDigest: 'digest-A',
    });
  });
});

describe('runs panel � P04 stale conflict via parent refresh-current', () => {
  it('stale alert focuses warning; refresh-current reads only the new pin and accepts B', async () => {
    seedRun(10, run({ id: 50, state: 'awaiting_acceptance', stateVersion: 7 }));
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 7, 'digest-A') };
    await openCard(10);
    await settle();
    setCheckbox('review-accept-confirm');
    expect((byTestId('review-accept-analysis') as HTMLButtonElement).disabled).toBe(false);
    // Second tab advances the server beyond the parent detail version.
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 9, 'digest-B') };
    bumpRun(50, {});
    state.eventPages = [
      {
        events: [
          {
            seq: 1,
            eventId: 'evt-p04-stale',
            type: 'run.transitioned',
            version: 1,
            occurredAt: '2026-06-01T12:00:00.000Z',
            actor: 'owner',
            payload: { runId: 50 },
          },
        ],
        nextCursor: 1,
      },
    ];
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle(10);
    expect(text('review-stale')).toContain('Run was modified since it was read');
    expect(document.activeElement).toBe(byTestId('review-stale'));
    expect(byTestId('review-accept-confirm')).toBeNull();
    // Refresh-current reloads the detail to the server version; surface is B.
    bumpRun(50, {});
    state.reviewSurfaceByRun = { 50: reviewSurfaceFor(50, 9, 'digest-B') };
    const before = calls.length;
    click('review-refresh-current');
    await settle(10);
    const reviewCalls = calls.slice(before).filter((c) => c.url.includes('/review'));
    expect(reviewCalls.length).toBeGreaterThan(0);
    expect(reviewCalls.every((c) => c.url.includes('expectedStateVersion=9'))).toBe(true);
    expect(text('review-digest')).toContain('digest-B');
    setCheckbox('review-accept-confirm');
    click('review-accept-analysis');
    await settle(10);
    const acceptance = calls.find(
      (c) => c.url === '/api/v1/runs/50/acceptance' && c.init?.method === 'POST',
    );
    expect(acceptance).toBeTruthy();
    expect(JSON.parse(String(acceptance?.init?.body))).toMatchObject({
      proposalDigest: 'digest-B',
    });
  });
});
