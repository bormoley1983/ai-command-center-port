/**
 * Board component tests (F2): the real board view under jsdom —
 * registration, project picker + strategy strip, default-area card list
 * with K5 marks, card screen (K11) with lifecycle + attempt controls,
 * K2 busy states, K4 same-key retry, K8 error strip + polling status,
 * and the K3 stale-response guard.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, StrictMode, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Board, retirePendingConversationDraft } from '../../src/client/Board.js';
import { registerProject } from '../../src/client/board-api.js';
import type {
  AttemptRecord,
  CardRecord,
  CardWithLatest,
  EventPage,
  ProjectDetail,
  ProjectRecord,
} from '../../src/client/board-api.js';

// Pass-through mock: every board-api function keeps its REAL
// implementation except registerProject, which the toErrorInfo fallback
// tests override to force NON-BoardApiError throws (those defensive
// branches are unreachable through the typed API otherwise).
vi.mock('../../src/client/board-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/board-api.js')>();
  return { ...actual, registerProject: vi.fn(actual.registerProject) };
});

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
const projectB: ProjectRecord = {
  id: 2,
  alias: 'Beta',
  rootPath: 'D:/DEV/beta',
  gitDetected: false,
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

const runningAttempt: AttemptRecord = {
  id: 20,
  cardId: 11,
  status: 'running',
  startedAt: '2026-06-01T12:00:00.000Z',
};

// --- scripted fetch router ----------------------------------------------------

interface RouterState {
  projects: ProjectRecord[];
  cardsByProject: Record<number, CardWithLatest[]>;
  detailByProject: Record<number, ProjectDetail>;
  cardById: Record<number, { card: CardRecord; attempts: AttemptRecord[] }>;
  /** Project ids whose card list stays pending until resolved (K3 tests). */
  deferCardListsFor?: number;
  /** Card ids whose card detail stays pending until resolved (K3 tests). */
  deferCardDetailsFor?: number;
  /** Per-URL failure status overrides (500 envelope with a typed code). */
  failures?: Record<string, number>;
  /** Successive /events poll responses; the LAST page repeats. */
  eventPages?: EventPage[];
}

let state: RouterState;
let attentionArmed = false;
let runDetailFixture: { run: unknown; questions: unknown[] } | null = null;
let deskWrongProject = false;
let deskRestart = false;
let deferDeskPage2 = false;
const pendingDeskResolvers: Array<(resp: unknown) => void> = [];
let deskSeqOverride: number | null = null;
// Keyed `${projectId}|${pageToken ?? ''}` -> DeskResult, checked first in
// the desk branch so tests can script multi-page, multi-project chains.
let deskPlan: Record<string, unknown> | null = null;
const deskDeferred: Array<{
  key: string;
  resolve: (resp: unknown) => void;
  reject: (err: unknown) => void;
  live: boolean;
}> = [];
const deskFailKeys = new Set<string>();
const deskDeferOnce = new Map<string, number>(); // key -> fetches to skip before deferring once
// FIFO of responses per planKey, checked before deskPlan.
let deskPlanQueue = new Map<string, unknown[]>();
let deskViewedRevOverride: number | null = null;
let calls: Array<{ url: string; init: RequestInit | undefined }>;
let pendingCardResolvers: Array<(cards: CardWithLatest[]) => void> = [];
let pendingCardDetailResolvers: Array<
  (detail: { card: CardRecord; attempts: AttemptRecord[] }) => void
> = [];

function ok(payload: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => payload } as Response;
}

function envelope(status: number, payload: Record<string, unknown>): Response {
  return ok({ code: 'x', message: 'x', correlationId: 'x', retryable: false, ...payload }, status);
}

function routeFetch(): (input: unknown, init?: RequestInit) => Promise<Response> {
  return async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });

    // Per-URL failure override (typed 500 envelope).
    const failureStatus = state.failures?.[url.split('?')[0] ?? url];
    if (failureStatus !== undefined) {
      return envelope(failureStatus, {
        code: 'internal_error',
        message: 'simulated server failure',
        correlationId: 'corr-fail-1',
        retryable: false,
      });
    }

    if (url.startsWith('/api/v1/projects') && !url.match(/\/projects\/\d+/)) {
      // GET list or POST register.
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { path: string; alias: string };
        const registered: ProjectRecord = {
          id: 100 + state.projects.length,
          alias: body.alias,
          rootPath: body.path,
          gitDetected: false,
          registeredAt: '2026-06-02T12:00:00.000Z',
          revision: 1,
        };
        state = {
          ...state,
          projects: [...state.projects, registered],
          detailByProject: {
            ...state.detailByProject,
            [registered.id]: {
              project: registered,
              exclusions: detailA.exclusions,
              capabilities: detailA.capabilities,
            },
          },
          cardsByProject: { ...state.cardsByProject, [registered.id]: [] },
        };
        return ok({ project: registered, duplicate: false }, 201);
      }
      return ok({ projects: state.projects });
    }

    const detailMatch = url.match(/^\/api\/v1\/projects\/(\d+)$/);
    if (detailMatch !== null) {
      const id = Number(detailMatch[1]);
      const detail = state.detailByProject[id];
      return detail === undefined
        ? envelope(404, { code: 'not_found', message: 'Project not found' })
        : ok(detail);
    }

    if (url.startsWith('/api/v1/cards?') || url === '/api/v1/cards') {
      const match = url.match(/projectId=(\d+)/);
      const projectId = match === null ? 0 : Number(match[1]);
      const cards = state.cardsByProject[projectId] ?? [];
      if (state.deferCardListsFor === projectId) {
        return new Promise<Response>((resolve) => {
          pendingCardResolvers.push((resolved) => resolve(ok({ cards: resolved })));
        });
      }
      return ok({ cards });
    }

    if (url.includes('/history')) {
      return ok({ entries: [], hasMore: false, nextBeforeSeq: null });
    }
    if (url.includes('/drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { body?: string };
        return ok({
          draft: {
            user: 'owner',
            projectId: 1,
            cardId: 11,
            purpose: 'follow-up',
            body: body.body ?? '',
            revision: 1,
            updatedAt: '2026-06-01T12:00:00.000Z',
          },
        });
      }
      return ok({ draft: null });
    }

    const cardDetailMatch = url.match(/^\/api\/v1\/cards\/(\d+)$/);
    if (cardDetailMatch !== null) {
      const id = Number(cardDetailMatch[1]);
      if (state.deferCardDetailsFor === id) {
        return new Promise<Response>((resolve) => {
          pendingCardDetailResolvers.push((resolved) => resolve(ok(resolved)));
        });
      }
      const detail = state.cardById[id];
      return detail === undefined
        ? envelope(404, { code: 'not_found', message: 'Card not found' })
        : ok(detail);
    }

    if (url.match(/^\/api\/v1\/projects\/(\d+)\/cards$/)) {
      return ok({ card: card({ id: 50, title: 'Created' }), duplicate: false }, 201);
    }

    if (url.match(/^\/api\/v1\/cards\/(\d+)\/attempts$/)) {
      return ok({ attempt: { ...runningAttempt, id: 60 }, duplicate: false }, 201);
    }

    if (url.match(/^\/api\/v1\/attempts\/(\d+)\/finish$/)) {
      return ok({ attempt: { ...runningAttempt, id: 60, status: 'succeeded' }, duplicate: false });
    }

    if (url.startsWith('/api/v1/desk')) {
      const pid = new URLSearchParams(url.split('?')[1] ?? '').get('projectId') ?? '1';
      const tok = new URLSearchParams(url.split('?')[1] ?? '').get('pageToken') ?? '';
      const planKey = `${pid}|${tok}`;
      const queued = deskPlanQueue.get(planKey);
      if (queued !== undefined && queued.length > 0) {
        const next = queued.shift();
        if (next !== undefined) {
          return ok(next);
        }
      }
      if (deskPlan !== null && planKey in deskPlan) {
        if (deskFailKeys.has(planKey)) {
          return Promise.reject(new Error('desk fetch failed'));
        }
        if (deskDeferOnce.has(planKey)) {
          const skip = deskDeferOnce.get(planKey)!;
          if (skip > 0) {
            deskDeferOnce.set(planKey, skip - 1);
          } else {
            deskDeferOnce.delete(planKey);
            return new Promise<Response>((resolve, reject) => {
              deskDeferred.push({
                key: planKey,
                resolve: (resp) => resolve(ok(resp)),
                reject: (err) => reject(err),
                live: true,
              });
            });
          }
        }
        const deferredIdx = deskDeferred.findIndex((d) => d.key === planKey && !d.live);
        if (deferredIdx !== -1) {
          // Single-use intercept marker: consume it, then park this
          // fetch as a live deferred promise the test resolves/rejects.
          deskDeferred.splice(deferredIdx, 1);
          return new Promise<Response>((resolve, reject) => {
            deskDeferred.push({
              key: planKey,
              resolve: (resp) => resolve(ok(resp)),
              reject: (err) => reject(err),
              live: true,
            });
          });
        }
        return ok(deskPlan[planKey]);
      }
      const page2 = url.includes('pageToken=t2');
      if (page2 && deferDeskPage2) {
        return new Promise<Response>((resolve) => {
          pendingDeskResolvers.push((resp) => resolve(ok(resp)));
        });
      }
      return ok({
        asOfSeq: deskSeqOverride ?? (page2 ? 2 : 1),
        viewedRev: deskViewedRevOverride ?? 0,
        projectId: deskWrongProject ? 999 : 1,
        scope: 'desk',
        counts: { cards: 1, pending: 2, unread: 0 },
        next: page2 ? null : 't2',
        items: [
          {
            cardId: page2 && !deskRestart ? 12 : 11,
            revision: 1,
            projectId: 1,
            area: 'default',
            title: page2 ? 'Second desk card' : 'Desk card',
            lane: 'waiting',
            status: 'open',
            assignee: null,
            runId: 7,
            stateVersion: 2,
            reason: page2 ? null : 'answer',
            actionRef: 'question-3',
            resultRef: null,
            allowedActions: ['open', 'answer'],
            blockedReason: 'awaiting_answer',
            queueOrder: null,
            updatedAt: '2026-06-01T12:00:00.000Z',
            pendingCount: page2 ? undefined : 2,
            badges: [],
          },
        ],
      });
    }
    if (url.startsWith('/api/v1/attention')) {
      return ok({
        asOfSeq: 1,
        scope: 'attention',
        counts: { pending: attentionArmed ? 1 : 0, unread: 0, cards: attentionArmed ? 1 : 0 },
        items: attentionArmed
          ? [
              {
                requestId: 'question-3',
                reason: 'answer',
                summary: 'Need answer?',
                cardId: 11,
                runId: 7,
                projectId: 1,
                revision: 2,
                actionRef: 'question-3',
                resultRef: null,
              },
            ]
          : [],
        next: null,
      });
    }
    if (url.startsWith('/api/v1/events')) {
      const pages = state.eventPages;
      if (pages === undefined || pages.length === 0) {
        return ok({ events: [], nextCursor: 0 });
      }
      // Consume pages in order; the LAST page repeats (poll loop).
      const page = pages.length > 1 ? pages.shift()! : pages[0]!;
      return ok(page);
    }

    // F3.5 runs endpoints: these board tests predate the runs panel, so
    // the panel's loads resolve to an empty list (its "No runs yet"
    // state) — the card screen must keep rendering without runs data.
    // F6-5 recovery view: empty (no in-flight operations) so the
    // read-only panel renders its empty state in board tests.
    if (url.startsWith('/api/v1/recovery')) {
      return ok({
        operations: [],
        heldReservations: 0,
        pendingApprovals: 0,
        generatedAt: '2026-12-19T20:00:00.000Z',
      });
    }
    if (url.startsWith('/api/v1/runs?')) {
      return ok({ runs: runDetailFixture ? [runDetailFixture.run] : [] });
    }
    if (url.match(/^\/api\/v1\/runs\/\d+$/)) {
      if (runDetailFixture) {
        return ok({
          ...runDetailFixture,
          planRevisions: [],
          decisions: [],
          failureReason: null,
          cycleCapPause: false,
        });
      }
      return envelope(404, { code: 'not_found', message: 'Run not found' });
    }

    return ok({});
  };
}

function resetState(): void {
  state = {
    projects: [],
    cardsByProject: {},
    detailByProject: {},
    cardById: {},
  };
  calls = [];
  deskWrongProject = false;
  deskViewedRevOverride = null;
  deskSeqOverride = null;
  deskRestart = false;
  deskPlan = null;
  deskDeferred.length = 0;
  deskFailKeys.clear();
  deskDeferOnce.clear();
  deskPlanQueue = new Map();
  deferDeskPage2 = false;
  pendingDeskResolvers.length = 0;
  runDetailFixture = null;
  pendingCardResolvers = [];
  pendingCardDetailResolvers = [];
  vi.stubGlobal('fetch', routeFetch());
}

// --- render + interaction helpers ---------------------------------------------

function renderBoard(options: { strict?: boolean } = {}): void {
  root = createRoot(container);
  act(() => {
    root?.render(
      options.strict ? createElement(StrictMode, null, createElement(Board)) : createElement(Board),
    );
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

/** Flush several microtask rounds (chained fetches: load -> select -> detail+cards). */
async function settle(rounds = 5): Promise<void> {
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
  const element = byTestId(testId) as HTMLInputElement | HTMLTextAreaElement | null;
  expect(element, `input ${testId} not found`).toBeTruthy();
  const proto =
    element instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setSelect(testId: string, value: string): void {
  const element = byTestId(testId) as HTMLSelectElement | null;
  expect(element, `select ${testId} not found`).toBeTruthy();
  act(() => {
    if (element !== null) {
      element.value = value;
    }
    element?.dispatchEvent(new Event('change', { bubbles: true }));
  });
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

describe('retirePendingConversationDraft', () => {
  it('deletes an exact acknowledgement and advances a dependent newer edit', () => {
    const pending = new Map([
      [1, { text: 'newer', revision: 3 }],
      [2, { text: 'exact', revision: 3 }],
    ]);
    retirePendingConversationDraft(pending, 1, 'acknowledged', 4);
    expect(pending.get(1)).toEqual({ text: 'newer', revision: 4 });
    retirePendingConversationDraft(pending, 2, 'exact', 4);
    expect(pending.has(2)).toBe(false);
    retirePendingConversationDraft(pending, 99, 'none', 1);
    expect(pending.has(99)).toBe(false);
  });
});

describe('empty state + registration', () => {
  it('shows the registration panel when no project exists and registers via the API', async () => {
    renderBoard();
    await settle();
    expect(byTestId('registration-panel')).not.toBeNull();

    // Disabled until both fields are filled.
    const registerButton = byTestId('register-button') as HTMLButtonElement;
    expect(registerButton.disabled).toBe(true);
    setInput('reg-path', 'D:/DEV/new-project');
    setInput('reg-alias', 'New Project');
    expect((byTestId('register-button') as HTMLButtonElement).disabled).toBe(false);

    click('register-button');
    await settle();

    // The POST carried path+alias, the CSRF header and an idempotency key.
    const post = calls.find(
      (call) => call.url === '/api/v1/projects' && call.init?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      path: 'D:/DEV/new-project',
      alias: 'New Project',
    });
    const headers = post?.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBeDefined();
    expect(headers['idempotency-key']).toBeTruthy();

    // After registration the board shows the project (picker + strip).
    expect(byTestId('registration-panel')).toBeNull();
    expect(text('project-root')).toBe('D:/DEV/new-project');
  });

  it('shows the error strip when registration fails (K8)', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).startsWith('/api/v1/projects') && init?.method === 'POST') {
        return envelope(409, {
          code: 'conflict',
          message: 'This directory is already registered as a project.',
          correlationId: 'corr-abc-123',
          retryable: false,
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    setInput('reg-path', 'D:/DEV/x');
    setInput('reg-alias', 'X');
    click('register-button');
    await settle();

    const strip = byTestId('error-strip');
    expect(strip).not.toBeNull();
    expect(text('error-strip')).toContain('already registered');
    expect(text('error-strip')).toContain('conflict');
    // The strip shows the truncated correlation id (first 8 chars).
    expect(text('error-strip')).toContain('corr-abc');
    // A failed mutation offers the same-key retry (K4).
    expect(byTestId('retry-mutation')).not.toBeNull();
  });
});

describe('Add project action (F2 review finding 1)', () => {
  beforeEach(() => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
  });

  it('registers a second project without dropping to the API', async () => {
    renderBoard();
    await settle();
    // The form is hidden once a project exists; the action reveals it.
    expect(byTestId('registration-panel')).toBeNull();
    expect(byTestId('add-project-button')).not.toBeNull();
    click('add-project-button');
    expect(byTestId('registration-panel')).not.toBeNull();
    expect(byTestId('add-project-button')).toBeNull();

    setInput('reg-path', 'D:/DEV/beta-dir');
    setInput('reg-alias', 'Beta Dir');
    click('register-button');
    await settle();

    // The POST carried the new workspace; the picker now has two
    // projects and the freshly registered one is selected.
    const post = calls.find(
      (call) => call.url === '/api/v1/projects' && call.init?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      path: 'D:/DEV/beta-dir',
      alias: 'Beta Dir',
    });
    const select = byTestId('project-select') as HTMLSelectElement;
    expect(select.options).toHaveLength(2);
    expect(select.value).toBe('101');
    expect(text('project-root')).toBe('D:/DEV/beta-dir');
  });

  it('closes the form again on Cancel', async () => {
    renderBoard();
    await settle();
    click('add-project-button');
    expect(byTestId('registration-panel')).not.toBeNull();
    click('cancel-register-button');
    expect(byTestId('registration-panel')).toBeNull();
    expect(byTestId('add-project-button')).not.toBeNull();
  });
});

describe('P07 desk projection', () => {
  it('attention navigate captures origin and return restores the card view', async () => {
    resetState();
    attentionArmed = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: card({ id: 11, title: 'Desk card' }), attempts: [] } },
    };
    renderBoard();
    await settle(30);
    const deskBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Desk card — waiting'),
    )!;
    act(() => {
      deskBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const attnBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Need answer?'),
    )!;
    act(() => {
      attnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-testid="attention-return"]')).not.toBeNull();
    const ret = container.querySelector('[data-testid="attention-return"]') as HTMLElement;
    act(() => {
      ret.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-testid="attention-return"]')).toBeNull();
  });

  it('attention question link resolves the exact question by ID across versions', async () => {
    resetState();
    attentionArmed = true;
    const runBase = {
      id: 7,
      cardId: 11,
      projectId: 1,
      goal: 'g',
      state: 'awaiting_answer',
      stateVersion: 3,
      resumeState: null,
      resumeReason: null,
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
      cycleExtension: 0,
    };
    runDetailFixture = {
      run: runBase,
      questions: [
        {
          id: 3,
          runId: 7,
          planRevisionId: 1,
          question: 'Need answer?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: null,
          answer: null,
          state: 'open',
        },
      ],
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: card({ id: 11, title: 'Desk card' }), attempts: [] } },
    };
    renderBoard();
    await settle(30);
    const attn = byTestId('attention-question-3') as HTMLElement;
    act(() => {
      attn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle(10);
    // Link revision 2 vs run version 3: the still-open question stays visible.
    expect(text('open-question')).toBe('Need answer?');
    expect(byTestId('attention-link-resolved')).toBeNull();
    // Answer it in another tab: version advances, exact question answered.
    runDetailFixture = {
      run: { ...runBase, stateVersion: 4, state: 'executing' },
      questions: [
        {
          id: 3,
          runId: 7,
          planRevisionId: 1,
          question: 'Need answer?',
          askedAt: '2026-06-01T12:00:00.000Z',
          answeredAt: '2026-06-01T13:00:00.000Z',
          answer: 'Use label X',
          state: 'answered',
        },
      ],
    };
    const ret = container.querySelector('[data-testid="attention-return"]') as HTMLElement;
    act(() => {
      ret.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const attn2 = byTestId('attention-question-3') as HTMLElement;
    act(() => {
      attn2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle(10);
    expect(byTestId('attention-link-resolved')).not.toBeNull();
    expect(text('attention-link-resolved')).toContain('Use label X');
    expect(byTestId('question-controls')).toBeNull();
    // Superseded: the question is gone entirely at a newer version.
    runDetailFixture = { run: { ...runBase, stateVersion: 5, state: 'executing' }, questions: [] };
    const ret2 = container.querySelector('[data-testid="attention-return"]') as HTMLElement;
    act(() => {
      ret2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const attn3 = byTestId('attention-question-3') as HTMLElement;
    act(() => {
      attn3.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle(10);
    expect(byTestId('attention-link-superseded')).not.toBeNull();
    expect(byTestId('question-controls')).toBeNull();
  });

  it('ignores a desk response scoped to another project', async () => {
    resetState();
    deskWrongProject = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    expect(container.textContent).not.toContain('Desk card — waiting');
    expect(container.querySelector('[aria-label="Desk projection"]')).toBeNull();
  });

  it('desk load-more replaces on a restarted first page', async () => {
    resetState();
    deskRestart = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const desk = container.querySelector('[aria-label="Desk projection"]')!;
    expect(
      [...desk.querySelectorAll('button')].filter((b) =>
        b.textContent?.includes('Second desk card'),
      ).length,
    ).toBe(1);
  });

  it('desk refresh preserves the loaded range on a newer watermark', async () => {
    resetState();
    const deskItem = (cardId: number, title: string): Record<string, unknown> => ({
      cardId,
      revision: 1,
      projectId: 1,
      area: 'default',
      title,
      lane: 'waiting',
      status: 'open',
      assignee: null,
      runId: 7,
      stateVersion: 2,
      reason: null,
      actionRef: 'question-3',
      resultRef: null,
      allowedActions: ['open'],
      blockedReason: 'awaiting_answer',
      queueOrder: null,
      updatedAt: '2026-06-01T12:00:00.000Z',
      badges: [],
    });
    const page = (
      seq: number,
      next: string | null,
      items: Record<string, unknown>[],
    ): Record<string, unknown> => ({
      asOfSeq: seq,
      viewedRev: 0,
      projectId: 1,
      scope: 'desk',
      counts: { cards: 1, pending: 2, unread: 0 },
      next,
      items,
    });
    deskPlan = {
      '1|': page(1, 't2', [deskItem(11, 'Desk card')]),
      '1|t2': page(1, null, [deskItem(12, 'Second desk card')]),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain('Second desk card');
    // Newer watermark: pending holds rows and marks stale.
    deskPlan = {
      '1|': page(3, 't2', [deskItem(11, 'Desk card')]),
      '1|t2': page(3, null, [deskItem(12, 'Second desk card')]),
    };
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('(stale)');
    expect(container.textContent).toContain('Second desk card');
    // Second sighting confirms and rebuilds the two-page range.
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).not.toContain('(stale)');
    expect(container.textContent).toContain('Desk card — waiting');
    expect(container.textContent).toContain('Second desk card');
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        b.textContent?.includes('Load more desk'),
      ),
    ).toBe(false);
  });

  it('desk pending revision is ordered by (seq, viewedRev): older receipt does not confirm', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskSeqOverride = 2;
    deskViewedRevOverride = 8;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('(stale)');
    // Older receipt at the same seq must not confirm the pending (2,8).
    deskViewedRevOverride = 7;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('(stale)');
    // Re-sighting the pending tuple confirms it.
    deskViewedRevOverride = 8;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).not.toContain('(stale)');
    expect(container.textContent).toContain('Desk card — waiting');
  });

  it('desk refresh ignores a lower watermark and clears stale on equal reconnect', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    state.failures = { '/api/v1/desk': 500 };
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('Desk (stale)');
    delete state.failures['/api/v1/desk'];
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).not.toContain('(stale)');
    expect(container.textContent).toContain('Desk card — waiting');
  });

  it('desk failure keeps confirmed desk and marks it stale', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    expect(container.textContent).toContain('Desk card — waiting');
    state.failures = { '/api/v1/desk': 500 };
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain('Desk (stale)');
    expect(container.textContent).toContain('Desk card — waiting');
  });

  it('attention return from board origin restores board view', async () => {
    resetState();
    attentionArmed = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const attnBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Need answer?'),
    )!;
    act(() => {
      attnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const ret = container.querySelector('[data-testid="attention-return"]') as HTMLElement;
    expect(ret).not.toBeNull();
    act(() => {
      ret.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-testid="attention-return"]')).toBeNull();
    expect(container.textContent).toContain('Desk card — waiting');
  });

  it('restores focus to the last non-attention control on return', async () => {
    resetState();
    attentionArmed = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const deskBtn = byTestId('desk-card-11') as HTMLElement;
    act(() => {
      // A focusin from an untagged control must not overwrite the
      // last tracked focus.
      container.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      deskBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      deskBtn.focus();
    });
    const attnBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Need answer?'),
    )!;
    act(() => {
      attnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    act(() => {
      (container.querySelector('[data-testid="attention-return"]') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(document.activeElement?.getAttribute('data-testid')).toBe('desk-card-11');
  });

  it('desk refresh ignores a lower (seq, viewedRev) snapshot', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    expect(container.textContent).toContain('Desk card — waiting');
    deskSeqOverride = 0;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('Desk card — waiting');
    expect(container.textContent).not.toContain('(stale)');
  });

  it('Load more desk is held while a newer first page is pending', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskSeqOverride = 3;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(container.textContent).toContain('(stale)');
    const deskFetches = (): number => calls.filter((c) => c.url.includes('pageToken=t2')).length;
    const before = deskFetches();
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    // Held pending: the continuation was not fetched at all.
    expect(deskFetches()).toBe(before);
    expect(container.textContent).not.toContain('Second desk card');
  });

  it('Load more desk replaces on a viewedRev mismatch', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskViewedRevOverride = 9;
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    // Receipt moved: the continuation is replaced, not appended, so the
    // desk shows exactly one entry (the returned page), not both pages.
    const desk = container.querySelector('[aria-label="Desk projection"]')!;
    expect(desk.querySelectorAll('ul li button').length).toBe(1);
    expect(desk.textContent).toContain('Second desk card');
  });

  it('Load more desk marks stale on failure and keeps confirmed rows', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    state.failures = { '/api/v1/desk': 500 };
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain('Desk (stale)');
    expect(container.textContent).toContain('Desk card — waiting');
    expect(container.textContent).not.toContain('Second desk card');
  });

  it('keeps the pending focus target until the detail mounts', async () => {
    resetState();
    attentionArmed = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: card({ id: 11, title: 'Desk card' }), attempts: [] } },
      deferCardDetailsFor: 11,
    };
    renderBoard();
    await settle();
    const deskBtn = byTestId('desk-card-11') as HTMLElement;
    act(() => {
      deskBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      deskBtn.focus();
    });
    const attnBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Need answer?'),
    )!;
    act(() => {
      attnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    act(() => {
      (container.querySelector('[data-testid="attention-return"]') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    // Detail still pending: the card view is not mounted yet.
    expect(container.querySelector('[data-testid="card-detail"]')).toBeNull();
    const resolvers = pendingCardDetailResolvers;
    pendingCardDetailResolvers = [];
    for (const resolve of resolvers) {
      resolve({ card: card({ id: 11, title: 'Desk card' }), attempts: [] });
    }
    await settle(10);
    expect(document.activeElement?.getAttribute('data-testid')).toBe('desk-card-11');
  });

  it('discards a delayed desk continuation superseded by a refresh', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deferDeskPage2 = true;
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    // Refresh moves the confirmed watermark; the delayed continuation
    // must then be discarded instead of appended.
    deskSeqOverride = 5;
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    const resolvers = pendingDeskResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve({
        asOfSeq: 2,
        viewedRev: 0,
        projectId: 1,
        scope: 'desk',
        counts: { cards: 1, pending: 2, unread: 0 },
        next: null,
        items: [
          {
            cardId: 12,
            revision: 1,
            projectId: 1,
            area: 'default',
            title: 'Second desk card',
            lane: 'waiting',
            status: 'open',
            assignee: null,
            runId: 7,
            stateVersion: 2,
            reason: null,
            actionRef: null,
            resultRef: null,
            allowedActions: ['open'],
            blockedReason: null,
            queueOrder: null,
            updatedAt: '2026-06-01T12:00:00.000Z',
            badges: [],
          },
        ],
      });
    }
    await settle();
    expect(container.textContent).not.toContain('Second desk card');
  });

  it('desk confirm at a newer viewedRev then ignores an older receipt', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskSeqOverride = 1;
    deskViewedRevOverride = 5;
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    refresh();
    await settle();
    expect(container.textContent).not.toContain('(stale)');
    // Older receipt at the same seq is now tuple-less and ignored.
    deskViewedRevOverride = 0;
    refresh();
    await settle();
    expect(container.textContent).toContain('Desk card — waiting');
    expect(container.textContent).not.toContain('(stale)');
  });

  it('desk confirm discards a continuation with a mismatched viewedRev', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskSeqOverride = 3;
    deskViewedRevOverride = 8;
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    deferDeskPage2 = true;
    refresh();
    await settle();
    const resolvers = pendingDeskResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve({
        asOfSeq: 3,
        viewedRev: 99,
        projectId: 1,
        scope: 'desk',
        counts: { cards: 1, pending: 2, unread: 0 },
        next: null,
        items: [],
      });
    }
    await settle();
    expect(container.textContent).not.toContain('Second desk card');
    expect(container.textContent).toContain('Desk card — waiting');
  });

  it('desk pending regression keeps the highest pending tuple and blocks Load more', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    deskSeqOverride = 2;
    deskViewedRevOverride = 8;
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    // A regression to (2,7) must not replace the pending (2,8).
    deskViewedRevOverride = 7;
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    expect((byTestId('desk-card-11') as HTMLElement).hasAttribute('disabled')).toBe(true);
    // An equal confirmed (1,0) must not clear the stale label either.
    deskSeqOverride = 1;
    deskViewedRevOverride = 0;
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    // Re-sighting (2,8) confirms and re-enables paging.
    deskSeqOverride = 2;
    deskViewedRevOverride = 8;
    refresh();
    await settle();
    expect(container.textContent).not.toContain('(stale)');
  });

  it('focus waits for the restored input when the detail loads late', async () => {
    resetState();
    attentionArmed = true;
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: card({ id: 11, title: 'Desk card' }), attempts: [] } },
      deferCardDetailsFor: 11,
    };
    renderBoard();
    await settle();
    const deskBtn = byTestId('desk-card-11') as HTMLElement;
    act(() => {
      deskBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      deskBtn.focus();
    });
    const attnBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Need answer?'),
    )!;
    act(() => {
      attnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    act(() => {
      (container.querySelector('[data-testid="attention-return"]') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    // Detail still pending: focus must not be stolen by board-heading.
    expect(document.activeElement?.getAttribute('data-testid')).not.toBe('board-heading');
    const resolvers = pendingCardDetailResolvers;
    pendingCardDetailResolvers = [];
    for (const resolve of resolvers) {
      resolve({ card: card({ id: 11, title: 'Desk card' }), attempts: [] });
    }
    await settle(10);
    expect(document.activeElement?.getAttribute('data-testid')).toBe('desk-card-11');
  });

  it('pages the desk projection with Load more desk', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain('Second desk card');
  });

  it('discards a delayed rebuild continuation after switching projects', async () => {
    resetState();
    const item = (projectId: number, cardId: number, title: string): Record<string, unknown> => ({
      cardId,
      revision: 1,
      projectId,
      area: 'default',
      title,
      lane: 'waiting',
      status: 'open',
      assignee: null,
      runId: 7,
      stateVersion: 2,
      reason: null,
      actionRef: 'question-3',
      resultRef: null,
      allowedActions: ['open'],
      blockedReason: 'awaiting_answer',
      queueOrder: null,
      updatedAt: '2026-06-01T12:00:00.000Z',
      badges: [],
    });
    const page = (
      projectId: number,
      seq: number,
      next: string | null,
      items: Record<string, unknown>[],
    ): Record<string, unknown> => ({
      asOfSeq: seq,
      viewedRev: 0,
      projectId,
      scope: 'desk',
      counts: { cards: 1, pending: 1, unread: 0 },
      next,
      items,
    });
    deskPlan = {
      '1|': page(1, 1, 't2', [item(1, 11, 'Desk card')]),
      '1|t2': page(1, 1, null, [item(1, 12, 'Second desk card')]),
      '2|': page(2, 1, null, [item(2, 21, 'Beta desk card')]),
    };
    state = {
      ...state,
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 11, title: 'Desk card' })],
        2: [card({ id: 21, title: 'Beta desk card' })],
      },
      detailByProject: { 1: detailA, 2: { ...detailA, project: projectB } },
      cardById: {},
    };
    renderBoard();
    await settle();
    const more = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain('Second desk card');
    // Move to seq 4 and confirm, deferring the rebuild continuation.
    deskPlan = {
      ...deskPlan,
      '1|': page(1, 4, 't2', [item(1, 11, 'Desk card')]),
      '1|t2': page(1, 4, null, [item(1, 12, 'Second desk card')]),
    };
    deskDeferred.push({
      key: '1|t2',
      resolve: () => undefined,
      reject: () => undefined,
      live: false,
    });
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    refresh();
    await settle(); // confirm: rebuild continuation deferred
    // Switch to B while the A continuation is still in flight.
    setSelect('project-select', '2');
    await settle();
    expect(container.textContent).toContain('Beta desk card');
    // Resolve A's delayed matching page: must not leak into B.
    const deferred = deskDeferred.splice(0).filter((d) => d.key === '1|t2');
    for (const d of deferred) {
      d.resolve(page(1, 4, null, [item(1, 12, 'Second desk card')]));
    }
    await settle(10);
    expect(container.textContent).toContain('Beta desk card');
    expect(container.textContent).not.toContain('Second desk card');
    expect(container.textContent).not.toContain('Desk card — waiting');
  });

  it('rebuilds a fully loaded three-page desk once when the revision advances and stabilizes', async () => {
    resetState();
    const item = (cardId: number, title: string): Record<string, unknown> => ({
      cardId,
      revision: 1,
      projectId: 1,
      area: 'default',
      title,
      lane: 'waiting',
      status: 'open',
      assignee: null,
      runId: 7,
      stateVersion: 2,
      reason: null,
      actionRef: 'question-3',
      resultRef: null,
      allowedActions: ['open'],
      blockedReason: 'awaiting_answer',
      queueOrder: null,
      updatedAt: '2026-06-01T12:00:00.000Z',
      badges: [],
    });
    const page = (
      seq: number,
      next: string | null,
      items: Record<string, unknown>[],
    ): Record<string, unknown> => ({
      asOfSeq: seq,
      viewedRev: 0,
      projectId: 1,
      scope: 'desk',
      counts: { cards: 3, pending: 3, unread: 0 },
      next,
      items,
    });
    const mkPlan = (seq: number): Record<string, unknown> => ({
      '1|': page(seq, 't2', [item(11, 'First desk card')]),
      '1|t2': page(seq, 't3', [item(12, 'Second desk card')]),
      '1|t3': page(seq, null, [item(13, 'Third desk card')]),
    });
    deskPlan = mkPlan(3);
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const clickMore = (): void => {
      const b = [...container.querySelectorAll('button')].find((x) =>
        x.textContent?.includes('Load more desk'),
      )!;
      act(() => {
        b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    };
    clickMore();
    await settle();
    clickMore();
    await settle();
    expect(container.textContent).toContain('Third desk card');
    expect(calls.filter((c) => c.url.includes('/api/v1/desk')).length).toBe(3);
    // Event on page two: seq 4, then stable. Confirm rebuilds exactly
    // the three displayed pages (depth 3) and does not restart again.
    deskPlan = mkPlan(4);
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    refresh();
    await settle();
    expect(container.textContent).toContain('(stale)');
    const before = calls.filter((c) => c.url.includes('/api/v1/desk')).length;
    refresh();
    await settle();
    expect(container.textContent).not.toContain('(stale)');
    expect(container.textContent).toContain('First desk card');
    expect(container.textContent).toContain('Second desk card');
    expect(container.textContent).toContain('Third desk card');
    expect(calls.filter((c) => c.url.includes('/api/v1/desk')).length).toBe(before + 3);
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        b.textContent?.includes('Load more desk'),
      ),
    ).toBe(false);
  });

  it('first-page-only refresh on a large project fetches no continuation', async () => {
    resetState();
    const item = (cardId: number, title: string): Record<string, unknown> => ({
      cardId,
      revision: 1,
      projectId: 1,
      area: 'default',
      title,
      lane: 'waiting',
      status: 'open',
      assignee: null,
      runId: 7,
      stateVersion: 2,
      reason: null,
      actionRef: 'question-3',
      resultRef: null,
      allowedActions: ['open'],
      blockedReason: 'awaiting_answer',
      queueOrder: null,
      updatedAt: '2026-06-01T12:00:00.000Z',
      badges: [],
    });
    const page = (
      seq: number,
      next: string | null,
      items: Record<string, unknown>[],
    ): Record<string, unknown> => ({
      asOfSeq: seq,
      viewedRev: 0,
      projectId: 1,
      scope: 'desk',
      counts: { cards: 9, pending: 9, unread: 0 },
      next,
      items,
    });
    deskPlan = {
      '1|': page(1, 't2', [item(11, 'Desk card')]),
      '1|t2': page(1, 't3', [item(12, 'Second desk card')]),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    deskPlan = {
      '1|': page(2, 't2', [item(11, 'Desk card')]),
      '1|t2': page(2, 't3', [item(12, 'Second desk card')]),
    };
    const refresh = (): void => {
      act(() => {
        (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    refresh();
    await settle();
    refresh();
    await settle();
    expect(container.textContent).toContain('Desk card — waiting');
    expect(container.textContent).not.toContain('Second desk card');
    expect(calls.filter((c) => c.url.includes('pageToken')).length).toBe(0);
  });

  const deskItemOf = (
    projectId: number,
    cardId: number,
    title: string,
  ): Record<string, unknown> => ({
    cardId,
    revision: 1,
    projectId,
    area: 'default',
    title,
    lane: 'waiting',
    status: 'open',
    assignee: null,
    runId: 7,
    stateVersion: 2,
    reason: null,
    actionRef: 'question-3',
    resultRef: null,
    allowedActions: ['open'],
    blockedReason: 'awaiting_answer',
    queueOrder: null,
    updatedAt: '2026-06-01T12:00:00.000Z',
    badges: [],
  });
  const deskPageOf = (
    projectId: number,
    seq: number,
    next: string | null,
    items: Record<string, unknown>[],
    viewedRev = 0,
  ): Record<string, unknown> => ({
    asOfSeq: seq,
    viewedRev,
    projectId,
    scope: 'desk',
    counts: { cards: items.length, pending: 1, unread: 0 },
    next,
    items,
  });
  const refreshDesk = (): void => {
    act(() => {
      (byTestId('desk-refresh') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
  };
  const clickDeskMore = (): void => {
    const b = [...container.querySelectorAll('button')].find((x) =>
      x.textContent?.includes('Load more desk'),
    )!;
    act(() => {
      b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  it('rejects a delayed restart first page older than a manually installed revision', async () => {
    resetState();
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')]),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Second desk card');
    // Confirm seq 4; continuation reports seq 5, so the rebuild restarts
    // from a fresh first page. Defer exactly that fresh fetch.
    deskPlan = {
      '1|': deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 5, null, [deskItemOf(1, 12, 'Second desk card')]),
    };
    refreshDesk();
    await settle();
    expect(container.textContent).toContain('(stale)');
    deskDeferOnce.set('1|', 1); // skip the confirm first-page fetch, defer the restart fresh fetch
    refreshDesk();
    await settle();
    const deferred = deskDeferred.filter((d) => d.key === '1|');
    expect(deferred.length).toBeGreaterThan(0); // the restart fresh fetch really was deferred
    // Manual advance to seq 6 installs before the fresh seq-5 page lands.
    deskPlan = {
      ...deskPlan,
      '1|': deskPageOf(1, 6, null, [deskItemOf(1, 11, 'Sixth desk card')]),
    };
    refreshDesk();
    await settle();
    refreshDesk();
    await settle();
    expect(container.textContent).toContain('Sixth desk card');
    // Release the older seq-5 fresh page: it must not overwrite seq 6,
    // without another refresh.
    for (const d of deferred) {
      d.resolve(deskPageOf(1, 5, null, [deskItemOf(1, 12, 'Fifth desk card')]));
    }
    await settle(10);
    expect(container.textContent).toContain('Sixth desk card');
    expect(container.textContent).not.toContain('Fifth desk card');
  });

  it('does not let a delayed A rebuild failure mark B stale after switching projects', async () => {
    resetState();
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')]),
      '2|': deskPageOf(2, 1, null, [deskItemOf(2, 21, 'Beta desk card')]),
    };
    state = {
      ...state,
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 11, title: 'Desk card' })],
        2: [card({ id: 21, title: 'Beta desk card' })],
      },
      detailByProject: { 1: detailA, 2: { ...detailA, project: projectB } },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Second desk card');
    // Defer A's rebuild continuation, then confirm seq 4 so the rebuild
    // is genuinely waiting on the deferred '1|t2' request.
    deskPlan = {
      ...deskPlan,
      '1|': deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 4, null, [deskItemOf(1, 12, 'Second desk card')]),
    };
    deskDeferred.push({
      key: '1|t2',
      resolve: () => undefined,
      reject: () => undefined,
      live: false,
    });
    refreshDesk();
    await settle();
    refreshDesk();
    await settle();
    expect(calls.some((c) => c.url.includes('projectId=1&pageToken=t2'))).toBe(true);
    const pending = deskDeferred.filter((d) => d.key === '1|t2');
    expect(pending.length).toBeGreaterThan(0);
    setSelect('project-select', '2');
    await settle();
    expect(container.textContent).toContain('Beta desk card');
    // Reject A's outstanding continuation after B mounts: B must stay
    // unmarked and fully usable.
    for (const d of pending) {
      d.reject(new Error('A continuation failed'));
    }
    await settle(10);
    expect(container.textContent).toContain('Beta desk card');
    expect(container.textContent).not.toContain('(stale)');
    expect(calls.some((c) => c.url === '/api/v1/desk?projectId=2')).toBe(true);
  });

  it('preserves the rebuild across an intervening equal refresh', async () => {
    resetState();
    const mk = (seq: number): Record<string, unknown> => ({
      '1|': deskPageOf(1, seq, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, seq, 't3', [deskItemOf(1, 12, 'Second desk card')]),
      '1|t3': deskPageOf(1, seq, null, [deskItemOf(1, 13, 'Third desk card')]),
    });
    deskPlan = mk(3);
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Third desk card');
    deskPlan = mk(4);
    deskDeferred.push({
      key: '1|t2',
      resolve: () => undefined,
      reject: () => undefined,
      live: false,
    });
    refreshDesk();
    await settle();
    refreshDesk();
    await settle(); // confirm seq 4, page two deferred
    // Equal refresh while page two is in flight must not truncate.
    refreshDesk();
    await settle();
    const deferred = deskDeferred.splice(0).filter((d) => d.key === '1|t2');
    for (const d of deferred) {
      d.resolve(deskPageOf(1, 4, 't3', [deskItemOf(1, 12, 'Second desk card')]));
    }
    await settle(10);
    expect(container.textContent).toContain('First desk card');
    expect(container.textContent).toContain('Second desk card');
    expect(container.textContent).toContain('Third desk card');
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        b.textContent?.includes('Load more desk'),
      ),
    ).toBe(false);
  });

  it('resumes a failed rebuild tail on an equal refresh', async () => {
    resetState();
    const mk = (seq: number): Record<string, unknown> => ({
      '1|': deskPageOf(1, seq, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, seq, 't3', [deskItemOf(1, 12, 'Second desk card')]),
      '1|t3': deskPageOf(1, seq, null, [deskItemOf(1, 13, 'Third desk card')]),
    });
    deskPlan = mk(3);
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    clickDeskMore();
    await settle();
    deskPlan = mk(4);
    deskFailKeys.add('1|t2');
    refreshDesk();
    await settle();
    refreshDesk();
    await settle(); // confirm, tail fails
    expect(container.textContent).toContain('(stale)');
    expect(container.textContent).not.toContain('Second desk card');
    deskFailKeys.delete('1|t2');
    refreshDesk();
    await settle(); // equal seq 4: resume from t2
    expect(container.textContent).toContain('First desk card');
    expect(container.textContent).toContain('Second desk card');
    expect(container.textContent).toContain('Third desk card');
    expect(container.textContent).not.toContain('(stale)');
  });

  it('restarts coherently when the sequence changes between pages one and two', async () => {
    resetState();
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')]),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    // Confirm seq 4; the continuation reports seq 5, so the rebuild
    // restarts from a fresh first page. Defer that fresh fetch and
    // release it at seq 5, then continue at seq 5.
    deskPlan = {
      '1|': deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'First desk card')]),
      '1|t2': deskPageOf(1, 5, 't3', [deskItemOf(1, 12, 'Second desk card')]),
      '1|t3': deskPageOf(1, 5, null, [deskItemOf(1, 13, 'Third desk card')]),
    };
    refreshDesk();
    await settle(); // pending hold at seq 4
    deskDeferOnce.set('1|', 1); // skip the confirm fetch, defer the restart fresh fetch
    refreshDesk();
    await settle(); // confirm seq 4, rebuild hits seq-5 continuation
    const deferred = deskDeferred.filter((d) => d.key === '1|' && d.live);
    expect(deferred.length).toBe(1);
    for (const d of deferred) {
      d.resolve(deskPageOf(1, 5, 't2', [deskItemOf(1, 11, 'First desk card')]));
    }
    await settle(10);
    expect(container.textContent).toContain('First desk card');
    expect(container.textContent).toContain('Second desk card');
    expect(container.textContent).not.toContain('Third desk card');
    expect(container.textContent).not.toContain('(stale)');
    // Manual paging still works on the rebuilt cursor.
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Third desk card');
    expect(container.textContent).not.toContain('(stale)');
  });

  it('restarts coherently on a viewedRev-only change', async () => {
    resetState();
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')], 0),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')], 0),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    // Same asOfSeq 3, but viewedRev advances 0 -> 1 on the first page:
    // confirmation rebuilds the range at the new viewedRev.
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')], 1),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')], 1),
    };
    refreshDesk();
    await settle(); // pending hold at viewedRev 1
    expect(container.textContent).toContain('(stale)');
    refreshDesk();
    await settle(); // confirm, rebuild at viewedRev 1
    expect(container.textContent).toContain('First desk card');
    expect(container.textContent).toContain('Second desk card');
    expect(container.textContent).not.toContain('(stale)');
  });

  it('retains the requested range on restart exhaustion and recovers on an equal refresh', async () => {
    resetState();
    const mk = (seq: number): Record<string, unknown> => ({
      '1|': deskPageOf(1, seq, 't2', [deskItemOf(1, 11, `Seq${seq} first desk card`)]),
      '1|t2': deskPageOf(1, seq, 't3', [deskItemOf(1, 12, `Seq${seq} second desk card`)]),
      '1|t3': deskPageOf(1, seq, null, [deskItemOf(1, 13, `Seq${seq} third desk card`)]),
    });
    deskPlan = mk(3);
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Seq3 third desk card');
    // Three successive mismatches: confirm seq 4, then continuations
    // report 5, 6 and 7, each followed by a fresh first page at the
    // newer tuple. The retry bound exhausts with a cursor remaining.
    deskPlanQueue.set('1|', [
      deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'Seq4 first desk card')]),
      deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'Seq4 first desk card')]),
      deskPageOf(1, 5, 't2', [deskItemOf(1, 11, 'Seq5 first desk card')]),
      deskPageOf(1, 6, 't2', [deskItemOf(1, 11, 'Seq6 first desk card')]),
      deskPageOf(1, 7, 't2', [deskItemOf(1, 11, 'Seq7 first desk card')]),
    ]);
    deskPlanQueue.set('1|t2', [
      deskPageOf(1, 5, 't3', [deskItemOf(1, 12, 'Seq5 second desk card')]),
      deskPageOf(1, 6, 't3', [deskItemOf(1, 12, 'Seq6 second desk card')]),
      deskPageOf(1, 7, 't3', [deskItemOf(1, 12, 'Seq7 second desk card')]),
    ]);
    deskPlan = {
      '1|': deskPageOf(1, 4, 't2', [deskItemOf(1, 11, 'Seq4 first desk card')]),
      '1|t3': deskPageOf(1, 7, null, [deskItemOf(1, 13, 'Seq7 third desk card')]),
    };
    refreshDesk();
    await settle(); // pending hold at seq 4
    refreshDesk();
    await settle(10); // confirm seq 4; rebuild exhausts after three restarts
    expect(container.textContent).toContain('(stale)');
    expect(container.textContent).toContain('Seq7 first desk card');
    // Stable equal refresh at seq 7: resume the retained three-page range.
    deskPlan = mk(7);
    refreshDesk();
    await settle();
    expect(container.textContent).toContain('Seq7 first desk card');
    expect(container.textContent).toContain('Seq7 second desk card');
    expect(container.textContent).toContain('Seq7 third desk card');
    expect(container.textContent).not.toContain('(stale)');
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        b.textContent?.includes('Load more desk'),
      ),
    ).toBe(false);
  });

  it('restarts on a viewedRev-only continuation mismatch', async () => {
    resetState();
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')], 0),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')], 0),
    };
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    clickDeskMore();
    await settle();
    // Confirm viewedRev 1 with the rebuild continuation deferred.
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'First desk card')], 1),
      '1|t2': deskPageOf(1, 3, null, [deskItemOf(1, 12, 'Second desk card')], 1),
    };
    deskDeferred.push({
      key: '1|t2',
      resolve: () => undefined,
      reject: () => undefined,
      live: false,
    });
    refreshDesk();
    await settle(); // pending hold at viewedRev 1
    refreshDesk();
    await settle(); // confirm, rebuild continuation deferred
    const pending = deskDeferred.filter((d) => d.key === '1|t2' && d.live);
    expect(pending.length).toBe(1);
    const firstPageCallsBefore = calls.filter((c) => c.url === '/api/v1/desk?projectId=1').length;
    // The continuation now reports viewedRev 2, so the rebuild must
    // restart from a fresh first page at viewedRev 2.
    deskPlan = {
      '1|': deskPageOf(1, 3, 't2', [deskItemOf(1, 11, 'Rev2 first desk card')], 2),
      '1|t2': deskPageOf(1, 3, 't3', [deskItemOf(1, 12, 'Rev2 second desk card')], 2),
      '1|t3': deskPageOf(1, 3, null, [deskItemOf(1, 13, 'Rev2 third desk card')], 2),
    };
    for (const d of pending) {
      d.resolve(deskPageOf(1, 3, 't3', [deskItemOf(1, 12, 'Rev2 second desk card')], 2));
    }
    await settle(10);
    expect(calls.filter((c) => c.url === '/api/v1/desk?projectId=1').length).toBeGreaterThan(
      firstPageCallsBefore,
    );
    expect(container.textContent).toContain('Rev2 first desk card');
    expect(container.textContent).toContain('Rev2 second desk card');
    expect(container.textContent).not.toContain('First desk card');
    expect(container.textContent).not.toContain('(stale)');
    clickDeskMore();
    await settle();
    expect(container.textContent).toContain('Rev2 third desk card');
  });

  it('renders desk lane, reason and pending count for the selected project', async () => {
    resetState();
    state = {
      ...state,
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Desk card' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    expect(container.textContent).toContain('Desk card — waiting (answer)');
    expect(container.textContent).toContain('2 pending');
  });
});

describe('project picker + strategy strip', () => {
  beforeEach(() => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: { 1: [], 2: [] },
      detailByProject: {
        1: detailA,
        2: {
          project: projectB,
          exclusions: detailA.exclusions,
          capabilities: detailA.capabilities,
        },
      },
      cardById: {},
    };
  });

  it('defaults to the first project and switches on selection', async () => {
    renderBoard();
    await settle();
    expect(text('project-root')).toBe('D:/DEV/alpha');

    setSelect('project-select', '2');
    await settle();
    expect(text('project-root')).toBe('D:/DEV/beta');
    expect(calls.some((call) => call.url === '/api/v1/cards?projectId=2')).toBe(true);
  });

  it('shows the Git strategy, exclusions and capabilities (K5/spec)', async () => {
    renderBoard();
    await settle();
    expect(text('git-badge')).toBe('Git repository');
    expect(text('exclusions')).toContain('.git');
    expect(text('capabilities')).toContain('tool.git: supported');

    setSelect('project-select', '2');
    await settle();
    expect(text('git-badge')).toBe('Not a Git repository');
  });

  it('hides controls of the previous project while the new one loads (F2 review finding 2)', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 10, title: 'Alpha Card' })],
        2: [card({ id: 30, projectId: 2, title: 'Beta Card' })],
      },
      detailByProject: {
        1: detailA,
        2: {
          project: projectB,
          exclusions: detailA.exclusions,
          capabilities: detailA.capabilities,
        },
      },
      cardById: {},
      deferCardListsFor: 2,
    };
    renderBoard();
    await settle();
    expect(byTestId('card-10')).not.toBeNull();

    setSelect('project-select', '2');
    await flush();
    // Project 2's card list is pending: NO stale controls from project 1
    // stay usable while the new record loads (or fails to load).
    expect(byTestId('card-10')).toBeNull();
    expect(byTestId('card-30')).toBeNull();
    expect(byTestId('project-strip')).toBeNull();
    expect(byTestId('project-loading')).not.toBeNull();

    // Resolve project 2's deferred card list.
    const resolvers = pendingCardResolvers;
    pendingCardResolvers = [];
    for (const resolve of resolvers) {
      resolve([card({ id: 30, projectId: 2, title: 'Beta Card' })]);
    }
    await settle();
    expect(byTestId('card-30')).not.toBeNull();
    expect(byTestId('project-loading')).toBeNull();
  });
});

describe('default area card list', () => {
  beforeEach(() => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [
          card({ id: 10, title: 'Card Ten' }),
          card({
            id: 11,
            title: 'Card Eleven',
            status: 'in_progress',
            latestAttempt: runningAttempt,
          }),
          card({
            id: 12,
            title: 'Card Twelve',
            status: 'done',
            latestAttempt: {
              id: 21,
              cardId: 12,
              status: 'failed',
              startedAt: '2026-06-01T10:00:00.000Z',
              finishedAt: '2026-06-01T11:00:00.000Z',
              resultSummary: 'tests red',
            },
          }),
        ],
      },
      detailByProject: { 1: detailA },
      cardById: {},
    };
  });

  it('renders cards as buttons with lifecycle + latest-outcome marks (K5/K6)', async () => {
    renderBoard();
    await settle();
    expect(byTestId('card-10')).not.toBeNull();
    expect(text('card-status-10')).toBe('Open');
    expect(text('card-outcome-10')).toBe('No attempts yet');
    expect(text('card-status-11')).toBe('In progress');
    expect(text('card-outcome-11')).toBe('Attempt running');
    expect(text('card-status-12')).toBe('Done');
    expect(text('card-outcome-12')).toContain('failed');
    expect(text('card-outcome-12')).toContain('tests red');
    // K6: semantic buttons.
    expect(byTestId('card-10')?.tagName).toBe('BUTTON');
  });

  it('shows the empty hint when the area has no cards', async () => {
    state.cardsByProject = { 1: [] };
    renderBoard();
    await settle();
    expect(text('no-cards')).toContain('No cards yet');
  });

  it('creates a card from the form', async () => {
    renderBoard();
    await settle();
    const createButton = byTestId('create-card-button') as HTMLButtonElement;
    expect(createButton.disabled).toBe(true);
    setInput('new-title', 'Fresh card');
    setInput('new-details', 'Some details');
    expect((byTestId('create-card-button') as HTMLButtonElement).disabled).toBe(false);
    click('create-card-button');
    await settle();

    const post = calls.find(
      (call) => call.url === '/api/v1/projects/1/cards' && call.init?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      title: 'Fresh card',
      details: 'Some details',
    });
    expect((post?.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
  });
});

describe('card screen (K11)', () => {
  beforeEach(() => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [
          card({ id: 10, title: 'Card Ten' }),
          card({
            id: 11,
            title: 'Card Eleven',
            status: 'in_progress',
            latestAttempt: runningAttempt,
          }),
        ],
      },
      detailByProject: { 1: detailA },
      cardById: {
        10: {
          card: { ...card({ id: 10, title: 'Card Ten' }) },
          attempts: [],
        },
        11: {
          card: { ...card({ id: 11, title: 'Card Eleven', status: 'in_progress' }) },
          attempts: [runningAttempt],
        },
      },
    };
  });

  it('navigates board -> card -> back with explicit navigation', async () => {
    renderBoard();
    await settle();
    click('card-11');
    await settle();
    expect(byTestId('card-detail')).not.toBeNull();
    expect(text('card-detail-title')).toBe('Card Eleven');
    expect(text('card-detail-status')).toBe('In progress');
    expect(calls.some((call) => call.url === '/api/v1/cards/11')).toBe(true);

    click('back-to-board');
    await settle();
    expect(byTestId('card-detail')).toBeNull();
    expect(byTestId('default-area')).not.toBeNull();
  });

  it('mounts the D3a conversation panel on the card detail view', async () => {
    renderBoard();
    await settle();
    click('card-11');
    await settle();
    expect(container.textContent).toContain('Conversation');
    expect(container.querySelector('textarea[aria-label="Draft"]')).not.toBeNull();
  });

  it('S12: pending draft autosaves with its revision and is retired on acknowledgement', async () => {
    renderBoard();
    await settle();
    click('card-11');
    await settle();
    const textarea = container.querySelector('textarea[aria-label="Draft"]')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setter.call(textarea, 'typed-pending');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(
      calls.some(
        (call) =>
          call.url.includes('/cards/11/drafts/follow-up') &&
          call.init?.method === 'PUT' &&
          String(call.init.body).includes('typed-pending'),
      ),
    ).toBe(true);
    // Acknowledged version retired: reopening shows no durable draft.
    click('back-to-board');
    await settle();
    click('card-11');
    await settle();
    expect(
      (container.querySelector('textarea[aria-label="Draft"]') as HTMLTextAreaElement).value,
    ).toBe('');
  });

  it('offers exactly the allowed lifecycle transitions per status', async () => {
    renderBoard();
    await settle();
    // open -> only in_progress.
    click('card-10');
    await settle();
    expect(byTestId('move-in_progress')).not.toBeNull();
    expect(byTestId('move-done')).toBeNull();
    click('back-to-board');
    await settle();
    // in_progress -> done + open.
    click('card-11');
    await settle();
    expect(byTestId('move-done')).not.toBeNull();
    expect(byTestId('move-open')).not.toBeNull();

    // Moving sends the expected revision (K contract).
    click('move-done');
    await settle();
    const patch = calls.find(
      (call) => call.url === '/api/v1/cards/11' && call.init?.method === 'PATCH',
    );
    expect(patch).toBeDefined();
    expect(JSON.parse(String(patch?.init?.body))).toEqual({
      status: 'done',
      expectedRevision: 1,
    });
  });

  it('marks done cards as terminal', async () => {
    state.cardById[12] = {
      card: { ...card({ id: 12, title: 'Done card', status: 'done' }) },
      attempts: [],
    };
    state.cardsByProject[1] = [card({ id: 12, title: 'Done card', status: 'done' })];
    renderBoard();
    await settle();
    click('card-12');
    await settle();
    expect(byTestId('move-done')).toBeNull();
    expect(byTestId('move-open')).toBeNull();
    expect(container.textContent).toContain('This card is done.');
  });

  it('respects keyboard navigation while the card detail is still loading', async () => {
    state.deferCardDetailsFor = 10;
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    const add = byTestId('add-project-button')!;
    add.focus();
    for (const resolve of pendingCardDetailResolvers) {
      resolve(state.cardById[10]!);
    }
    await settle();
    expect(byTestId('back-to-board')).not.toBeNull();
    expect(document.activeElement).toBe(add);
  });

  it('renders attempt history and the attempt controls', async () => {
    renderBoard();
    await settle();
    click('card-11');
    await settle();
    expect(byTestId('attempt-20')).not.toBeNull();
    expect(text('attempt-20')).toContain('running');
    expect(byTestId('card-detail-status')?.getAttribute('role')).toBe('status');
    expect(byTestId('attempt-20')?.parentElement?.getAttribute('aria-live')).toBe('polite');
    // A running attempt exposes the finish controls.
    expect(byTestId('finish-controls')).not.toBeNull();
    expect(byTestId('finish-succeeded-20')).not.toBeNull();
    expect(byTestId('finish-failed-20')).not.toBeNull();

    setInput('finish-summary', 'all green');
    click('finish-succeeded-20');
    await settle();
    const finish = calls.find(
      (call) => call.url === '/api/v1/attempts/20/finish' && call.init?.method === 'POST',
    );
    expect(finish).toBeDefined();
    expect(JSON.parse(String(finish?.init?.body))).toEqual({
      status: 'succeeded',
      resultSummary: 'all green',
    });
  });

  it('starts an attempt from the card screen', async () => {
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    expect(text('no-attempts')).toContain('No attempts yet');
    click('start-attempt');
    await settle();
    const start = calls.find(
      (call) => call.url === '/api/v1/cards/10/attempts' && call.init?.method === 'POST',
    );
    expect(start).toBeDefined();
    expect((start?.init?.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
  });
});

describe('mutation busy state (K2) and same-key retry (K4)', () => {
  beforeEach(() => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: { 10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] } },
    };
  });

  it('disables actions while a mutation is in flight', async () => {
    let resolvePost: ((response: Response) => void) | undefined;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input) === '/api/v1/cards/10' && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    click('move-in_progress');
    await flush();

    const moveButton = byTestId('move-in_progress') as HTMLButtonElement;
    expect(moveButton.disabled).toBe(true);
    expect(moveButton.textContent).toContain('Working');

    resolvePost?.(
      ok({
        card: card({ id: 10, title: 'Card Ten', status: 'in_progress', revision: 2 }),
        duplicate: false,
      }),
    );
    await settle();
    expect((byTestId('move-in_progress') as HTMLButtonElement | null)?.disabled ?? false).toBe(
      false,
    );
  });

  it('retries a failed mutation with the SAME idempotency key and recovers', async () => {
    let failNextPatch = true;
    const keys: Array<string | undefined> = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      const headers = init?.headers as Record<string, string> | undefined;
      if (String(input) === '/api/v1/cards/10' && init?.method === 'PATCH') {
        keys.push(headers?.['idempotency-key']);
        if (failNextPatch) {
          failNextPatch = false;
          return envelope(503, {
            code: 'transient_failure',
            message: 'simulated transient failure',
            correlationId: 'corr-xyz-789',
            retryable: true,
          });
        }
        return ok({
          card: card({ id: 10, title: 'Card Ten', status: 'in_progress', revision: 2 }),
          duplicate: true,
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    click('move-in_progress');
    await settle();

    // K8: the error strip shows the typed envelope.
    expect(text('error-strip')).toContain('simulated transient failure');
    expect(text('error-strip')).toContain('transient_failure');
    expect(text('error-strip')).toContain('corr-xyz');
    expect(text('error-strip')).toContain('retryable');

    // K4: retry re-sends the SAME key; the duplicate replay recovers.
    click('retry-mutation');
    await settle();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(byTestId('error-strip')).toBeNull();
  });

  it('discards a stale digest-conflict retry after a transient failure', async () => {
    let patchCount = 0;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input) === '/api/v1/cards/10' && init?.method === 'PATCH') {
        patchCount += 1;
        if (patchCount === 1) {
          return envelope(503, {
            code: 'transient_failure',
            message: 'transient',
            correlationId: 'c1',
            retryable: true,
          });
        }
        return envelope(409, {
          code: 'conflict',
          message:
            "acceptance is bound to proposal digest d-old, but the run's current proposal digest is d-new — re-review the current proposal",
          correlationId: 'c2',
          retryable: false,
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    click('move-in_progress');
    await settle();
    expect(byTestId('retry-mutation')).not.toBeNull();
    click('retry-mutation');
    await settle();
    expect(patchCount).toBe(2);
    expect(byTestId('retry-mutation')).toBeNull();
  });
});

describe('polling status indicator (K8)', () => {
  it('shows Live after a successful poll and Reconnecting after a failure', async () => {
    let eventsFail = true;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).startsWith('/api/v1/events')) {
        if (eventsFail) {
          throw new Error('network down');
        }
        return ok({ events: [], nextCursor: 0 });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    // The mount-time poll failed -> disconnected indicator.
    expect(text('polling-status')).toBe('Reconnecting…');
    eventsFail = false;
    // The visibilitychange reschedule polls immediately (schedule(0));
    // the timer callback is a MACROTASK — wait it out, then flush.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect(text('polling-status')).toBe('Live');
  });
});

describe('recovery panel refresh on reconnect (F6-5)', () => {
  it('re-fetches recovery evidence when polling reconnects', async () => {
    state = {
      projects: [projectA],
      cardsByProject: {},
      detailByProject: { 1: detailA },
      cardById: {},
    };
    let eventsFail = true;
    let recoveryCalls = 0;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).startsWith('/api/v1/events')) {
        if (eventsFail) {
          throw new Error('network down');
        }
        return ok({ events: [], nextCursor: 0 });
      }
      if (String(input).startsWith('/api/v1/recovery')) {
        recoveryCalls += 1;
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    const select = byTestId('project-select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    act(() => {
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    const before = recoveryCalls;
    expect(before).toBeGreaterThan(0);
    eventsFail = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect(text('polling-status')).toBe('Live');
    expect(recoveryCalls).toBeGreaterThan(before);
  });

  it('discards a deferred recovery lookup after a manual card selection', async () => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [card({ id: 10, title: 'Card Ten' }), card({ id: 11, title: 'Card Eleven' })],
      },
      detailByProject: { 1: detailA },
      cardById: {
        10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] },
        11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] },
      },
    };
    let resolveRun!: (value: Response) => void;
    const runPromise = new Promise<Response>((resolve) => {
      resolveRun = resolve;
    });
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('/api/v1/recovery')) {
        return ok({
          operations: [
            {
              operationId: 'op-1',
              kind: 'file_apply',
              runId: 9,
              projectId: 1,
              status: 'started',
              reconciliationStatus: null,
              classification: 'preimage-verified',
              disposition: 'resumable',
              processOwnership: 'absent',
              safeNextSteps: [],
              blocksConflictingWork: false,
              hasUnresolvedEvidence: false,
              paths: [],
            },
          ],
          heldReservations: 0,
          pendingApprovals: 0,
          generatedAt: '2026-12-19T20:00:00.000Z',
        });
      }
      if (url === '/api/v1/runs/9') {
        return runPromise;
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    const select = byTestId('project-select') as HTMLSelectElement;
    act(() => {
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    const button = byTestId('recovery-open-run') as HTMLButtonElement;
    await act(async () => {
      button.click();
    });
    await settle();
    // Manual selection while the deep-link lookup is still pending.
    click('card-11');
    await settle();
    expect(text('card-detail-title')).toBe('Card Eleven');
    // The deferred response must be discarded, not replace the selection.
    resolveRun(
      ok({
        run: { id: 9, cardId: 10 },
        planRevisions: [],
        questions: [],
        decisions: [],
        failureReason: null,
      }),
    );
    await settle();
    expect(text('card-detail-title')).toBe('Card Eleven');
  });

  it('opens the recovery run in RunsPanel via its card (no /runs route)', async () => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [card({ id: 10, title: 'Card Ten' }), card({ id: 11, title: 'Card Eleven' })],
      },
      detailByProject: { 1: detailA },
      cardById: {
        10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] },
        11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] },
      },
    };
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('/api/v1/recovery')) {
        return ok({
          operations: [
            {
              operationId: 'op-1',
              kind: 'file_apply',
              runId: 9,
              projectId: 1,
              status: 'started',
              reconciliationStatus: null,
              classification: 'preimage-verified',
              disposition: 'resumable',
              processOwnership: 'absent',
              safeNextSteps: [],
              blocksConflictingWork: false,
              hasUnresolvedEvidence: false,
              paths: [],
            },
          ],
          heldReservations: 0,
          pendingApprovals: 0,
          generatedAt: '2026-12-19T20:00:00.000Z',
        });
      }
      if (url === '/api/v1/runs/9') {
        return ok({
          run: { id: 9, cardId: 10 },
          planRevisions: [],
          questions: [],
          decisions: [],
          failureReason: null,
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    const select = byTestId('project-select') as HTMLSelectElement;
    act(() => {
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    const button = byTestId('recovery-open-run') as HTMLButtonElement;
    expect(button).not.toBeNull();
    await act(async () => {
      button.click();
    });
    await settle();
    expect(text('card-detail-title')).toBe('Card Ten');
    const runFetchesAfterOpen = calls.filter((call) => call.url === '/api/v1/runs/9').length;
    expect(runFetchesAfterOpen).toBeGreaterThan(0);
    // The deep-link is scoped to its card: opening an unrelated card
    // must not re-fetch or select the previous run.
    click('back-to-board');
    await settle();
    click('card-11');
    await settle();
    expect(text('card-detail-title')).toBe('Card Eleven');
    expect(calls.filter((call) => call.url === '/api/v1/runs/9')).toHaveLength(runFetchesAfterOpen);
  });
});

describe('stale-response guard (K3)', () => {
  it('discards a slow project-1 card list when the user switched to project 2', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 10, title: 'Stale Alpha Card' })],
        2: [card({ id: 30, projectId: 2, title: 'Fresh Beta Card' })],
      },
      detailByProject: {
        1: detailA,
        2: {
          project: projectB,
          exclusions: detailA.exclusions,
          capabilities: detailA.capabilities,
        },
      },
      cardById: {},
      deferCardListsFor: 1,
    };
    renderBoard();
    await flush();
    // Project 1's detail loaded but its card list is still pending.
    // Switch to project 2 while the stale request is in flight.
    setSelect('project-select', '2');
    await settle();
    expect(text('project-root')).toBe('D:/DEV/beta');
    expect(byTestId('card-30')).not.toBeNull();

    // Now the stale project-1 response lands — it must be discarded.
    const resolvers = pendingCardResolvers;
    pendingCardResolvers = [];
    for (const resolve of resolvers) {
      resolve([card({ id: 10, title: 'Stale Alpha Card' })]);
    }
    await settle();
    expect(byTestId('card-30')).not.toBeNull();
    expect(byTestId('card-10')).toBeNull();
  });

  it('discards a stale loadProjects result (StrictMode double mount)', async () => {
    // StrictMode double-invokes effects in development: two loadProjects
    // calls overlap and the FIRST result must be discarded (K3 guard).
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard({ strict: true });
    await settle();
    // The board rendered from the surviving (second) load — no crash,
    // no duplicate state corruption.
    expect(byTestId('board')).not.toBeNull();
    expect(text('project-root')).toBe('D:/DEV/alpha');
  });
});

describe('load-error paths (K8)', () => {
  it('shows the strip when the project detail fails to load', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
      failures: { '/api/v1/projects/1': 500 },
    };
    renderBoard();
    await settle();
    expect(text('error-strip')).toContain('simulated server failure');
    expect(text('error-strip')).toContain('internal_error');
  });

  it('shows the strip when the card detail fails to load', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: {},
      failures: { '/api/v1/cards/10': 500 },
    };
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    expect(text('error-strip')).toContain('simulated server failure');
  });
});

describe('event-driven refresh (A7)', () => {
  const eventPage: EventPage = {
    events: [
      {
        seq: 1,
        eventId: 'evt-1',
        type: 'card.created',
        version: 1,
        occurredAt: '2026-06-01T12:00:00.000Z',
        actor: 'tester',
        payload: { cardId: 99 },
      },
    ],
    nextCursor: 1,
  };

  it('refetches the board view when an event arrives', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
      eventPages: [eventPage],
    };
    renderBoard();
    await settle();
    const cardsCallsBefore = calls.filter((call) => call.url.startsWith('/api/v1/cards?')).length;
    // Visibility reschedule -> immediate poll -> event -> refresh refetch.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    const cardsCallsAfter = calls.filter((call) => call.url.startsWith('/api/v1/cards?')).length;
    expect(cardsCallsAfter).toBeGreaterThan(cardsCallsBefore);
  });

  it('reloads the project list on a project.registered event (F2 review finding 3)', async () => {
    // A registration from ANOTHER tab/host must become visible without
    // a manual reload: the event handler refetches the project list.
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
      eventPages: [
        {
          events: [
            {
              seq: 1,
              eventId: 'evt-reg',
              type: 'project.registered',
              version: 1,
              occurredAt: '2026-06-01T12:00:00.000Z',
              actor: 'other-tab',
              payload: { projectId: 2 },
            },
          ],
          nextCursor: 1,
        },
      ],
    };
    renderBoard();
    await settle();
    expect((byTestId('project-select') as HTMLSelectElement).options).toHaveLength(1);

    // Another tab registers project B; the poll delivers its event and
    // the handler reloads the list.
    state.projects = [projectA, projectB];
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect((byTestId('project-select') as HTMLSelectElement).options).toHaveLength(2);
  });

  it('keeps rendering when the board refresh fails (the poller holds the cursor)', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    expect(byTestId('card-10')).not.toBeNull();

    // The refresh's detail fetch fails: the STRICT refresh propagates to
    // the poller, which holds the cursor and re-delivers the same events;
    // the last rendered state stays (F2 review finding 3).
    state.failures = { '/api/v1/projects/1': 500 };
    state.eventPages = [eventPage];
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect(byTestId('card-10')).not.toBeNull();
  });

  it('keeps the card screen when the card refresh fails (the poller holds the cursor)', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: { 10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    expect(byTestId('card-detail')).not.toBeNull();

    // The refresh's card fetch fails: the strict refresh propagates to
    // the poller (cursor held, same events re-delivered); the card
    // screen keeps its last rendered state.
    state.failures = { '/api/v1/cards/10': 500 };
    state.eventPages = [eventPage];
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();
    expect(byTestId('card-detail')).not.toBeNull();
    expect(text('card-detail-title')).toBe('Card Ten');
  });

  it('discards a card-view refresh made stale by a project switch (K3)', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 10, title: 'Alpha Card' })],
        2: [card({ id: 30, projectId: 2, title: 'Beta Card' })],
      },
      detailByProject: {
        1: detailA,
        2: {
          project: projectB,
          exclusions: detailA.exclusions,
          capabilities: detailA.capabilities,
        },
      },
      cardById: { 10: { card: { ...card({ id: 10, title: 'Alpha Card' }) }, attempts: [] } },
      deferCardDetailsFor: 10,
      eventPages: [eventPage],
    };
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    // Event -> onEvents -> refresh (card branch) -> getCard(10) pending.
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle();

    // Switch project mid-refresh (the picker is visible on the card
    // screen too); the pending card refreshes become stale.
    setSelect('project-select', '2');
    await settle();
    expect(text('project-root')).toBe('D:/DEV/beta');

    const resolvers = pendingCardDetailResolvers;
    pendingCardDetailResolvers = [];
    for (const resolve of resolvers) {
      resolve({ card: { ...card({ id: 10, title: 'Stale Alpha' }) }, attempts: [] });
    }
    await settle();
    // Project 2's board still renders; the stale card screen did not return.
    expect(text('project-root')).toBe('D:/DEV/beta');
    expect(byTestId('card-detail')).toBeNull();
  });
});

describe('card screen variants', () => {
  it('renders the no-details placeholder and a finished attempt without summary', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'No Details Card' })] },
      detailByProject: { 1: detailA },
      cardById: {
        10: {
          card: { ...card({ id: 10, title: 'No Details Card', details: '' }) },
          attempts: [
            {
              id: 20,
              cardId: 10,
              status: 'succeeded',
              startedAt: '2026-06-01T10:00:00.000Z',
              finishedAt: '2026-06-01T11:00:00.000Z',
              // no resultSummary
            },
          ],
        },
      },
    };
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    expect(text('card-detail-details')).toBe('(no details)');
    // Finished attempt renders its finish time; no summary suffix.
    const attemptText = text('attempt-20');
    expect(attemptText).toContain('finished 2026-06-01T11:00:00.000Z');
    expect(attemptText).not.toContain(' — ');
  });

  it('finishes an attempt with an empty summary (no resultSummary sent)', async () => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [
          card({
            id: 11,
            title: 'Card Eleven',
            status: 'in_progress',
            latestAttempt: runningAttempt,
          }),
        ],
      },
      detailByProject: { 1: detailA },
      cardById: {
        11: {
          card: { ...card({ id: 11, title: 'Card Eleven', status: 'in_progress' }) },
          attempts: [runningAttempt],
        },
      },
    };
    renderBoard();
    await settle();
    click('card-11');
    await settle();
    click('finish-succeeded-20');
    await settle();
    const finish = calls.find(
      (call) => call.url === '/api/v1/attempts/20/finish' && call.init?.method === 'POST',
    );
    expect(finish).toBeDefined();
    // Empty summary -> the field is omitted entirely.
    expect(JSON.parse(String(finish?.init?.body))).toEqual({ status: 'succeeded' });
  });

  it('marks the failed outcome on a running card list entry', async () => {
    state = {
      projects: [projectA],
      cardsByProject: {
        1: [
          card({
            id: 12,
            title: 'Card Twelve',
            latestAttempt: {
              id: 22,
              cardId: 12,
              status: 'failed',
              startedAt: '2026-06-01T10:00:00.000Z',
              finishedAt: '2026-06-01T10:30:00.000Z',
              // no resultSummary — terminal status, no suffix
            },
          }),
        ],
      },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    const outcome = text('card-outcome-12');
    expect(outcome).toBe('Latest: failed');
    expect(outcome).not.toContain(' — ');
  });

  it('renders non-empty details, an attempt summary, and marks an attempt failed', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 13, title: 'Card Thirteen' })] },
      detailByProject: { 1: detailA },
      cardById: {
        13: {
          card: { ...card({ id: 13, title: 'Card Thirteen', details: 'Detailed description' }) },
          attempts: [
            {
              id: 23,
              cardId: 13,
              status: 'running',
              startedAt: '2026-06-01T10:00:00.000Z',
            },
            {
              id: 24,
              cardId: 13,
              status: 'succeeded',
              startedAt: '2026-06-01T09:00:00.000Z',
              finishedAt: '2026-06-01T09:30:00.000Z',
              resultSummary: 'All good',
            },
          ],
        },
      },
    };
    renderBoard();
    await settle();
    click('card-13');
    await settle();
    // Non-empty details render verbatim (no placeholder).
    expect(text('card-detail-details')).toBe('Detailed description');
    // A finished attempt with a summary renders the summary suffix.
    expect(text('attempt-24')).toContain(' — All good');
    // The OTHER finish button (Mark failed) posts the failed status.
    click('finish-failed-23');
    await settle();
    const finish = calls.find(
      (call) => call.url === '/api/v1/attempts/23/finish' && call.init?.method === 'POST',
    );
    expect(finish).toBeDefined();
    expect(JSON.parse(String(finish?.init?.body))).toEqual({ status: 'failed' });
  });
});

describe('retry failure + busy label (K2/K4)', () => {
  it('keeps the retry button and same key when the retry fails again', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: { 10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] } },
    };
    let patchAttempts = 0;
    const keys: Array<string | undefined> = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input) === '/api/v1/cards/10' && init?.method === 'PATCH') {
        patchAttempts += 1;
        keys.push((init?.headers as Record<string, string> | undefined)?.['idempotency-key']);
        return envelope(503, {
          code: 'transient_failure',
          message: `failure ${String(patchAttempts)}`,
          correlationId: 'corr-again',
          retryable: true,
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    click('move-in_progress');
    await settle();
    expect(text('error-strip')).toContain('failure 1');

    // Retry fails again: same key, strip updates, retry button persists.
    click('retry-mutation');
    await settle();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(text('error-strip')).toContain('failure 2');
    expect(byTestId('retry-mutation')).not.toBeNull();
  });

  it('shows the busy label while a retry is in flight (K2)', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 10, title: 'Card Ten' })] },
      detailByProject: { 1: detailA },
      cardById: { 10: { card: { ...card({ id: 10, title: 'Card Ten' }) }, attempts: [] } },
    };
    let resolveRetry: ((response: Response) => void) | undefined;
    let failFirst = true;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input) === '/api/v1/cards/10' && init?.method === 'PATCH') {
        if (failFirst) {
          failFirst = false;
          return envelope(503, {
            code: 'transient_failure',
            message: 'first failure',
            correlationId: 'corr-busy',
            retryable: true,
          });
        }
        return new Promise<Response>((resolve) => {
          resolveRetry = resolve;
        });
      }
      return routeFetch()(input, init);
    }) as unknown as typeof fetch);
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    click('move-in_progress');
    await settle();
    click('retry-mutation');
    await flush();
    // The retry button shows its busy label while the retry is in flight.
    const retryButton = byTestId('retry-mutation') as HTMLButtonElement | null;
    expect(retryButton).not.toBeNull();
    expect(retryButton?.disabled).toBe(true);
    expect(retryButton?.textContent).toContain('Retrying');
    resolveRetry?.(ok({ card: card({ id: 10, title: 'Card Ten', revision: 2 }), duplicate: true }));
    await settle();
  });
});

// The toErrorInfo fallback tests force NON-BoardApiError throws through a
// pass-through mock of registerProject (defensive branches are otherwise
// unreachable — every API path produces typed errors).
describe('toErrorInfo fallback (mock-driven)', () => {
  it('labels a plain Error throw as unexpected with its message', async () => {
    state = { projects: [], cardsByProject: {}, detailByProject: {}, cardById: {} };
    renderBoard();
    await settle();
    vi.mocked(registerProject).mockImplementationOnce(() => {
      throw new Error('plain failure');
    });
    setInput('reg-path', 'D:/DEV/x');
    setInput('reg-alias', 'X');
    click('register-button');
    await settle();
    expect(text('error-strip')).toContain('plain failure');
    expect(text('error-strip')).toContain('unexpected');
  });

  it('labels a non-Error throw as "Unexpected error"', async () => {
    state = { projects: [], cardsByProject: {}, detailByProject: {}, cardById: {} };
    renderBoard();
    await settle();
    vi.mocked(registerProject).mockImplementationOnce(() => {
      // biome-ignore lint: deliberately rejecting with a non-Error
      throw 'string failure';
    });
    setInput('reg-path', 'D:/DEV/x');
    setInput('reg-alias', 'X');
    click('register-button');
    await settle();
    expect(text('error-strip')).toContain('Unexpected error');
    expect(text('error-strip')).toContain('unexpected');
  });
});

describe('D6c shortcut events', () => {
  it('add-project opens the registration form; create-task focuses the new-card title', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [] },
      detailByProject: { 1: detailA },
      cardById: {},
    };
    renderBoard();
    await settle();
    await act(async () => {
      window.dispatchEvent(new Event('d6c:add-project'));
    });
    expect(byTestId('add-project-button')).toBeNull(); // form replaced the toggle
    await act(async () => {
      window.dispatchEvent(new Event('d6c:create-task'));
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(document.activeElement?.getAttribute('data-testid')).toBe('new-title');
    const { getBoardLifecycle } = await import('../../src/client/d6c-bridge.js');
    const lifecycle = getBoardLifecycle();
    expect(lifecycle).not.toBeNull();
    expect(lifecycle?.hasUnsavedInput()).toBe(false);
    await expect(lifecycle?.persistDraft()).resolves.toBe(true);
    await expect(lifecycle?.selectedRun()).resolves.toBeNull();
  });

  it('persistDraft saves every dirty draft under its own project and card', async () => {
    const detailB: ProjectDetail = {
      project: projectB,
      exclusions: detailA.exclusions,
      capabilities: detailA.capabilities,
    };
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 10, title: 'Card Ten' })],
        2: [card({ id: 20, title: 'Card Twenty', projectId: 2 })],
      },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {
        10: { card: card({ id: 10, title: 'Card Ten' }), attempts: [] },
        20: { card: card({ id: 20, title: 'Card Twenty', projectId: 2 }), attempts: [] },
      },
    };
    const draftPuts: string[] = [];
    const base = routeFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/drafts/')) {
          if (init?.method === 'PUT') {
            draftPuts.push(url);
          }
          return ok({ draft: null });
        }
        return base(input, init);
      }) as unknown as typeof fetch,
    );
    renderBoard();
    await settle();
    click('card-10');
    await settle();
    setInput('new-run-goal', 'goal for ten');
    await settle();
    await act(async () => {
      const select = byTestId('project-select') as HTMLSelectElement;
      select.value = '2';
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await settle();
    click('card-20');
    await settle();
    setInput('new-run-goal', 'goal for twenty');
    await settle();
    const { getBoardLifecycle } = await import('../../src/client/d6c-bridge.js');
    const lifecycle = getBoardLifecycle();
    expect(lifecycle?.hasUnsavedInput()).toBe(true);
    await lifecycle?.persistDraft();
    expect(draftPuts).toHaveLength(2);
    expect(draftPuts.some((u) => u.includes('/cards/10/drafts/d6c-board'))).toBe(true);
    expect(draftPuts.some((u) => u.includes('/cards/20/drafts/d6c-board'))).toBe(true);
  });
});

describe('S10 workspace recovery', () => {
  const detailB: ProjectDetail = {
    project: projectB,
    exclusions: detailA.exclusions,
    capabilities: detailA.capabilities,
  };
  it('empty project offers Create task that focuses the new-card form', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: { 1: [card({ id: 11, title: 'Existing' })], 2: [] },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {},
    };
    renderBoard();
    await settle();
    setSelect('project-select', '2');
    await settle();
    expect(text('no-cards')).toContain('No cards yet');
    const createTask = byTestId('empty-create-task') as HTMLButtonElement | null;
    expect(createTask, 'empty project should offer a Create task action').not.toBeNull();
    expect(createTask?.textContent).toContain('Create task');
    click('empty-create-task');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('new-title');
  });

  it('missing project routes to next authorised project and clears stale content', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 11, title: 'Existing' })],
        2: [card({ id: 21, title: 'Stale', projectId: 2 })],
      },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {},
    };
    renderBoard();
    await settle();
    setSelect('project-select', '1');
    await settle();
    expect(text('project-root')).toBe('D:/DEV/alpha');
    setInput('new-title', 'draft for missing project');
    setInput('new-details', 'do not leak');
    // Project B disappears server-side (unregistered / unauthorised) while selected.
    state = { ...state, projects: [projectA], detailByProject: { 1: detailA } };
    setSelect('project-select', '2');
    await settle(8);
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('1');
    expect(text('project-root')).toBe('D:/DEV/alpha');
    expect(text('missing-project-recovery')).toContain('no longer available');
    expect(byTestId('error-strip')).toBeNull();
    expect(byTestId('card-21')).toBeNull();
    expect(text('card-11')).toContain('Existing');
    expect((byTestId('new-title') as HTMLInputElement).value).toBe('');
    expect((byTestId('new-details') as HTMLTextAreaElement).value).toBe('');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('project-select');
  });

  it('event-driven 404 for a displayed project recovers without a selection change', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 11, title: 'Unique A card' })],
        2: [card({ id: 21, title: 'Unique B card', projectId: 2 })],
      },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {},
      eventPages: [
        {
          events: [
            {
              seq: 1,
              eventId: 'evt-s10',
              type: 'card.updated',
              version: 1,
              occurredAt: '2026-06-01T12:00:00.000Z',
              actor: 'tester',
              payload: { cardId: 11 },
            },
          ],
          nextCursor: 1,
        },
      ],
    };
    renderBoard();
    await settle();
    setSelect('project-select', '2');
    await settle();
    expect(text('card-21')).toContain('Unique B card');
    // B disappears; an event-driven refresh (no selection change) must recover.
    state = { ...state, projects: [projectA], detailByProject: { 1: detailA } };
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle(10);
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('1');
    expect(text('project-root')).toBe('D:/DEV/alpha');
    expect(text('missing-project-recovery')).toContain('no longer available');
    expect(byTestId('card-21')).toBeNull();
    expect(text('card-11')).toContain('Unique A card');
  });

  it('404 followed by list 503 keeps stale cleared, retry loads A without remounting', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: { 1: [card({ id: 11, title: 'Unique A card' })], 2: [] },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {},
    };
    renderBoard();
    await settle();
    setSelect('project-select', '2');
    await settle();
    setInput('new-title', 'draft for missing project');
    state = { ...state, detailByProject: { 1: detailA }, failures: { '/api/v1/projects': 503 } };
    setSelect('project-select', '1');
    await settle();
    setSelect('project-select', '2');
    await settle(10);
    expect(text('error-strip')).toContain('simulated server failure');
    expect(text('missing-project-recovery')).toContain('could not be refreshed');
    expect(byTestId('card-11')).toBeNull();
    expect(byTestId('recovery-retry')).not.toBeNull();
    // List recovers; Retry (no remount, no registration) loads A.
    state = { ...state, projects: [projectA], failures: {} };
    click('recovery-retry');
    await settle(10);
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('1');
    expect(text('project-root')).toBe('D:/DEV/alpha');
    expect(text('card-11')).toContain('Unique A card');
    expect(byTestId('error-strip')).toBeNull();
    expect(text('missing-project-recovery')).toContain('Showing the next available project');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('project-select');
  });

  it('project.registered list dropping B clears draft and reroutes to A', async () => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: {
        1: [card({ id: 11, title: 'Unique A card' })],
        2: [card({ id: 21, title: 'Unique B card', projectId: 2 })],
      },
      detailByProject: { 1: detailA, 2: detailB },
      cardById: {},
      eventPages: [
        {
          events: [
            {
              seq: 1,
              eventId: 'evt-reg',
              type: 'project.registered',
              version: 1,
              occurredAt: '2026-06-01T12:00:00.000Z',
              actor: 'tester',
              payload: {},
            },
          ],
          nextCursor: 1,
        },
      ],
    };
    renderBoard();
    await settle();
    setSelect('project-select', '2');
    await settle();
    expect(text('card-21')).toContain('Unique B card');
    setInput('new-title', 'B draft');
    setInput('new-details', 'B details');
    // Authoritative list now omits B; an event reload drops it.
    state = { ...state, projects: [projectA], detailByProject: { 1: detailA } };
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await settle(10);
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('1');
    expect(text('card-11')).toContain('Unique A card');
    expect(byTestId('card-21')).toBeNull();
    expect((byTestId('new-title') as HTMLInputElement).value).toBe('');
    expect((byTestId('new-details') as HTMLTextAreaElement).value).toBe('');
    expect(text('missing-project-recovery')).toContain('no longer available');
  });

  it('404 with no remaining projects shows empty-state feedback and focuses registration', async () => {
    state = { projects: [projectB], cardsByProject: { 2: [] }, detailByProject: {}, cardById: {} };
    renderBoard();
    await settle(8);
    expect(text('missing-project-recovery')).toContain('No projects remain');
    expect(byTestId('registration-panel')).not.toBeNull();
    expect(document.activeElement?.getAttribute('data-testid')).toBe('reg-path');
  });
});

describe('Task 10 deep-link popstate', () => {
  beforeEach(() => {
    state = {
      projects: [projectA, projectB],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })], 2: [] },
      detailByProject: {
        1: detailA,
        2: {
          project: projectB,
          exclusions: detailA.exclusions,
          capabilities: detailA.capabilities,
        },
      },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
  });

  it('popstate restores project, card view, then board view', async () => {
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=board&projectId=2');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('2');
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect(text('card-detail-title')).toContain('Card Eleven');
    window.history.pushState({}, '', '/?view=card&cardId=11');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect(text('card-detail-title')).toContain('Card Eleven');
    window.history.pushState({}, '', '/?view=card');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    window.history.pushState({}, '', '/?view=metrics');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect((byTestId('project-select') as HTMLSelectElement).value).toBe('1');
  });
});

describe('Task 10 runId binding on traversal', () => {
  it('popstate with runId opens that run on its card; board popstate clears it', async () => {
    runDetailFixture = {
      run: {
        id: 7,
        cardId: 11,
        projectId: 1,
        goal: 'g',
        state: 'executing',
        stateVersion: 1,
        resumeState: null,
        resumeReason: null,
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:00:00.000Z',
        cycleExtension: 0,
      },
      questions: [],
    };
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(10);
    expect(byTestId('run-detail')).not.toBeNull();
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect(byTestId('run-detail')).toBeNull();
  });
});

describe('Review 35dc0028 remediation', () => {
  const runFixture = {
    run: {
      id: 7,
      cardId: 11,
      projectId: 1,
      goal: 'g',
      state: 'executing',
      stateVersion: 1,
      resumeState: null,
      resumeReason: null,
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
      cycleExtension: 0,
    },
    questions: [],
  };

  it('canonical boot URL: first card navigation pushes, not replaces', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    window.history.replaceState({}, '', '/?view=board&projectId=1');
    renderBoard();
    await settle();
    const before = window.history.length;
    act(() => {
      (byTestId('desk-card-11') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(window.location.search).toContain('view=card');
    expect(window.history.length).toBe(before + 1);
  });

  it('traversal flag is scoped: Board->Preferences->Back->Board->card writes URL', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=preferences');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    act(() => {
      (byTestId('desk-card-11') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(window.location.search).toContain('view=card');
    expect(window.location.search).toContain('cardId=11');
  });

  it('Back to board while getRun is pending invalidates the lookup', async () => {
    runDetailFixture = runFixture;
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    // Back before the getRun response resolves.
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(10);
    expect(byTestId('run-detail')).toBeNull();
    expect(byTestId('card-detail-title')).toBeNull();
  });

  it('traversal run 7 -> run 8 on the same card selects run 8', async () => {
    runDetailFixture = runFixture;
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(10);
    expect(text('run-detail-state')).toBe('Executing');
    runDetailFixture = {
      ...runFixture,
      run: { ...runFixture.run, id: 8, state: 'paused' },
    };
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=8');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(10);
    expect(text('run-detail-state')).toBe('Paused');
  });

  it('hidden board does not write navigation', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    window.history.replaceState({}, '', '/?from=2026-01-01');
    const HiddenBoard = (): JSX.Element => createElement(Board, { hidden: true });
    const r = createRoot(container);
    act(() => {
      r.render(createElement(HiddenBoard));
    });
    await settle();
    expect(window.location.search).toBe('?from=2026-01-01');
    act(() => {
      r.unmount();
    });
  });

  it('board-sync event resets a mounted card view to the board URL', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    act(() => {
      (byTestId('desk-card-11') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await settle();
    expect(text('card-detail-title')).toContain('Card Eleven');
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new CustomEvent('herdr:board-sync'));
    });
    await settle();
    expect(text('card-detail-title')).toBe('');
    expect(byTestId('desk-card-11')).not.toBeNull();
  });

  it('board-sync to a card URL opens the card and clears run when absent', async () => {
    runDetailFixture = {
      run: {
        id: 7,
        cardId: 11,
        projectId: 1,
        goal: 'g',
        state: 'executing',
        stateVersion: 1,
        resumeState: null,
        resumeReason: null,
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:00:00.000Z',
        cycleExtension: 0,
      },
      questions: [],
    };
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new CustomEvent('herdr:board-sync'));
    });
    await settle(10);
    expect(byTestId('run-detail')).not.toBeNull();
    expect(text('run-detail-state')).toBe('Executing');
  });

  it('scroll after card focus syncs the board entry scroll', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    window.history.replaceState({}, '', '/?view=board&projectId=1');
    renderBoard();
    await settle();
    const gridBtn = byTestId('card-11') as HTMLElement;
    act(() => {
      gridBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      gridBtn.focus();
    });
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(window.location.search).toContain('focus=card-11');
  });

  it('focusing a grid card button syncs the board entry', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    window.history.replaceState({}, '', '/?view=board&projectId=1');
    renderBoard();
    await settle();
    const gridBtn = byTestId('card-11') as HTMLElement;
    act(() => {
      gridBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      gridBtn.focus();
    });
    expect(window.location.search).toContain('focus=card-11');
  });

  it('mismatched run detail does not switch cards', async () => {
    runDetailFixture = {
      ...runFixture,
      run: { ...runFixture.run, cardId: 99 },
    };
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    renderBoard();
    await settle();
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(10);
    // The requested card stays on screen; no switch to card 99, and
    // no unvalidated run selection is published.
    expect(text('card-detail-title')).toContain('Card Eleven');
    expect(window.location.search).toContain('cardId=11');
    expect(byTestId('run-detail')).toBeNull();
  });

  it('reopening the same card after Back pushes a fresh entry', async () => {
    state = {
      projects: [projectA],
      cardsByProject: { 1: [card({ id: 11, title: 'Card Eleven' })] },
      detailByProject: { 1: detailA },
      cardById: { 11: { card: { ...card({ id: 11, title: 'Card Eleven' }) }, attempts: [] } },
    };
    window.history.replaceState({}, '', '/?view=board&projectId=1');
    renderBoard();
    await settle();
    const openCard = (): void => {
      act(() => {
        (byTestId('desk-card-11') as HTMLElement).dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
    };
    openCard();
    await settle();
    expect(window.location.search).toContain('view=card');
    window.history.pushState({}, '', '/?view=board&projectId=1');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    const afterBack = window.history.length;
    openCard();
    await settle();
    expect(window.location.search).toContain('view=card');
    expect(window.history.length).toBe(afterBack + 1);
  });
});
