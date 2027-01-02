/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReviewSurface } from '../../src/client/ReviewSurface.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { ReviewSurface as ReviewSurfaceData } from '../../src/client/runs-api.js';
const surface: ReviewSurfaceData = {
  runId: 1,
  state: 'awaiting_acceptance',
  stateVersion: 7,
  revisions: [{ revision: 1, frozen: false, superseded: true, goal: 'old' }],
  latestProposal: {
    id: 'p1',
    status: 'proposed',
    proposalDigest: 'digest-1',
    analysisOnly: true,
    operations: [],
    checks: [
      {
        id: 1,
        proposalId: 'p1',
        checkKind: 'typecheck',
        operationId: null,
        observedStatus: 'passed',
        observedDetail: null,
        source: 'recorded_execution',
        createdAt: '2026-12-29T00:00:00.000Z',
      },
    ],
    reviews: [
      {
        id: 2,
        outcome: 'approved',
        verified: true,
        findings: JSON.stringify([{ severity: 'minor', message: 'ok' }]),
        limitations: null,
      },
    ],
    verifiedApproved: true,
    snapshotOperationId: null,
  },
  proposals: [
    {
      id: 'p0',
      status: 'superseded',
      proposalDigest: 'digest-0',
      analysisResult: 'old analysis',
      analysisOnly: true,
      operations: [],
      checks: [],
      reviews: [
        {
          id: 1,
          outcome: 'changes_requested',
          verified: true,
          findings: JSON.stringify([{ severity: 'major', message: 'old finding' }]),
          limitations: 'limited',
        },
      ],
    },
    {
      id: 'p1',
      status: 'proposed',
      proposalDigest: 'digest-1',
      analysisResult: 'fresh analysis',
      analysisOnly: true,
      operations: [],
      checks: [
        {
          id: 1,
          proposalId: 'p1',
          checkKind: 'typecheck',
          operationId: null,
          observedStatus: 'passed',
          observedDetail: null,
          source: 'recorded_execution',
          createdAt: '2026-12-29T00:00:00.000Z',
        },
      ],
      reviews: [
        {
          id: 2,
          outcome: 'approved',
          verified: true,
          findings: JSON.stringify([{ severity: 'minor', message: 'ok' }]),
          limitations: null,
        },
      ],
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
  eligibleActions: ['accept-analysis', 'reject-proposal', 'rerun-review'],
  readLink: '/api/v1/runs/1/review',
};

vi.mock('../../src/client/runs-api.js', () => ({
  getReviewSurface: vi.fn(),
  getApplicationSupport: vi
    .fn()
    .mockResolvedValue({ available: false, backendId: null, reason: 'disabled' }),
  getOperationJournal: vi.fn().mockResolvedValue({
    operationId: 'op-1',
    status: 'completed',
    paths: [{ relPath: 'a.txt', state: 'completed' }],
    outcome: 'Changes verified',
    gitState: 'dirty',
  }),
}));

import { getReviewSurface } from '../../src/client/runs-api.js';
const mocked = vi.mocked(getReviewSurface);
const asSurface = (v: unknown): ReviewSurfaceData => v as ReviewSurfaceData;

let root: Root | undefined;
let container: HTMLDivElement;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.clearAllMocks();
});

async function render(
  callbacks: {
    onAcceptAnalysis?: ReturnType<typeof vi.fn>;
    onRejectProposal?: ReturnType<typeof vi.fn>;
    onRerunReview?: ReturnType<typeof vi.fn>;
    onRefreshPin?: ReturnType<typeof vi.fn>;
  } = {},
): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(ReviewSurface, {
        runId: 1,
        pinnedVersion: 7,
        onRefreshPin: (callbacks.onRefreshPin ??
          vi.fn().mockResolvedValue(undefined)) as () => Promise<void>,
        busy: false,
        onAcceptAnalysis: (callbacks.onAcceptAnalysis ?? vi.fn().mockResolvedValue(undefined)) as (
          digest: string,
        ) => Promise<void>,
        onRejectProposal: (callbacks.onRejectProposal ?? vi.fn().mockResolvedValue(undefined)) as (
          digest: string,
        ) => Promise<void>,
        onRerunReview: (callbacks.onRerunReview ??
          vi.fn().mockResolvedValue(undefined)) as () => Promise<void>,
      }),
    );
  });
}

describe('ReviewSurface', () => {
  it('shows the No write support banner when the backend registry is unavailable', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    expect(
      container.querySelector('[data-testid="application-unavailable"]')?.textContent,
    ).toContain('No write support');
  });
  it('requires separate confirmation before accept-analysis is enabled', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    expect(container.querySelector('[data-testid="review-finding-2-0"]')?.textContent).toContain(
      'ok',
    );
    const btn = container.querySelector(
      '[data-testid="review-accept-analysis"]',
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await act(async () => {
      (
        container.querySelector('[data-testid="review-accept-confirm"]') as HTMLInputElement
      ).click();
    });
    expect(btn.disabled).toBe(false);
  });

  it('confirmation for A does not carry to B on rerender', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    await act(async () => {
      (
        container.querySelector('[data-testid="review-accept-confirm"]') as HTMLInputElement
      ).click();
    });
    expect(
      (container.querySelector('[data-testid="review-accept-analysis"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    mocked.mockResolvedValueOnce({
      ...surface,
      stateVersion: 8,
      latestProposal: { ...surface.latestProposal!, proposalDigest: 'digest-2' },
      proposals: surface.proposals.map((pr) => ({
        ...pr,
        proposalDigest: pr.id === 'p1' ? 'digest-2' : pr.proposalDigest,
      })),
    });
    await act(async () => {
      root!.render(
        createElement(ReviewSurface, {
          runId: 1,
          pinnedVersion: 8,
          onRefreshPin: vi.fn().mockResolvedValue(undefined),
          busy: false,
          onAcceptAnalysis: vi.fn().mockResolvedValue(undefined),
          onRejectProposal: vi.fn().mockResolvedValue(undefined),
          onRerunReview: vi.fn().mockResolvedValue(undefined),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="review-accept-analysis"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('fires accept, reject and rerun callbacks and switches proposal evidence', async () => {
    const onAccept = vi.fn().mockResolvedValue(undefined);
    const onReject = vi.fn().mockResolvedValue(undefined);
    const onRerun = vi.fn().mockResolvedValue(undefined);
    mocked.mockResolvedValue(surface);
    await render({
      onAcceptAnalysis: onAccept,
      onRejectProposal: onReject,
      onRerunReview: onRerun,
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="review-accept-confirm"]') as HTMLInputElement
      ).click();
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="review-accept-analysis"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="review-reject-proposal"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="review-rerun"]') as HTMLButtonElement).click();
    });
    expect(onAccept).toHaveBeenCalledWith('digest-1');
    expect(onReject).toHaveBeenCalledWith('digest-1');
    expect(onRerun).toHaveBeenCalled();
    const picker = container.querySelector(
      '[data-testid="review-proposal-picker"]',
    ) as HTMLSelectElement;
    await act(async () => {
      picker.value = 'p0';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="review-digest"]')?.textContent).toBe(
      'Digest: digest-0',
    );
  });

  it('refresh click calls parent once and fresh pin requires new consent', async () => {
    const onRefreshPin = vi.fn().mockResolvedValue(undefined);
    mocked.mockRejectedValueOnce(
      Object.assign(new Error('stale'), {
        detail: { reason: 'modified since read', readLink: '/api/v1/runs/1/review' },
      }),
    );
    await render({ onRefreshPin });
    expect(container.querySelector('[data-testid="review-refresh-current"]')).not.toBeNull();
    await act(async () => {
      (
        container.querySelector('[data-testid="review-refresh-current"]') as HTMLButtonElement
      ).click();
    });
    expect(onRefreshPin).toHaveBeenCalledTimes(1);
    mocked.mockResolvedValue({
      ...surface,
      stateVersion: 8,
      latestProposal: { ...surface.latestProposal!, proposalDigest: 'digest-2' },
    });
    await act(async () => {
      root!.render(
        createElement(ReviewSurface, {
          runId: 1,
          pinnedVersion: 8,
          onRefreshPin,
          busy: false,
          onAcceptAnalysis: vi.fn().mockResolvedValue(undefined),
          onRejectProposal: vi.fn().mockResolvedValue(undefined),
          onRerunReview: vi.fn().mockResolvedValue(undefined),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocked.mock.calls.at(-1)?.[1]).toBe(8);
    expect(
      (container.querySelector('[data-testid="review-accept-analysis"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('stale pin shows reason, read link and focuses warning', async () => {
    mocked.mockRejectedValue(
      Object.assign(new Error('stale'), {
        detail: { reason: 'Run was modified since it was read', readLink: '/api/v1/runs/1/review' },
      }),
    );
    await render();
    expect(container.querySelector('[data-testid="review-stale"]')?.textContent).toContain(
      'modified since',
    );
    expect(container.querySelector('[data-testid="review-refresh-current"]')).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="review-stale"]'));
  });

  it('steps through proposal history with arrow keys and stops at both ends', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    const picker = container.querySelector<HTMLSelectElement>(
      '[data-testid="review-proposal-picker"]',
    )!;
    const press = async (key: string): Promise<boolean> => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => {
        picker.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };

    expect(picker.value).toBe('p1');
    expect(await press('Tab')).toBe(false);
    expect(await press('ArrowDown')).toBe(true);
    expect(picker.value).toBe('p1');
    expect(await press('ArrowUp')).toBe(true);
    expect(picker.value).toBe('p0');
    expect(container.textContent).toContain('old analysis');
    expect(await press('ArrowUp')).toBe(true);
    expect(picker.value).toBe('p0');
    expect(await press('ArrowDown')).toBe(true);
    expect(picker.value).toBe('p1');
    expect(container.querySelector('[data-testid="review-accept-analysis"]')).not.toBeNull();
  });

  it('selecting a superseded revision shows and focuses a warning', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    const select = container.querySelector(
      '[data-testid="review-proposal-picker"]',
    ) as HTMLSelectElement;
    await act(async () => {
      select.value = 'p0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="review-superseded-warning"]')).not.toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="review-superseded-warning"]'),
    );
  });

  it('does not steal focus back to superseded warning on rerender of same selection', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    const picker = container.querySelector(
      '[data-testid="review-proposal-picker"]',
    ) as HTMLSelectElement;
    await act(async () => {
      picker.value = 'p0';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="review-superseded-warning"]'),
    );
    await act(async () => {
      picker.focus();
      root!.render(
        createElement(ReviewSurface, {
          runId: 1,
          pinnedVersion: 7,
          onRefreshPin: vi.fn().mockResolvedValue(undefined),
          busy: false,
          onAcceptAnalysis: vi.fn().mockResolvedValue(undefined),
          onRejectProposal: vi.fn().mockResolvedValue(undefined),
          onRerunReview: vi.fn().mockResolvedValue(undefined),
        }),
      );
    });
    expect(document.activeElement).toBe(picker);
  });

  it('duplicate accept activation while decision in flight calls handler once', async () => {
    let release!: () => void;
    const onAccept = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    mocked.mockResolvedValue(surface);
    await render({ onAcceptAnalysis: onAccept });
    await act(async () => {
      (
        container.querySelector('[data-testid="review-accept-confirm"]') as HTMLInputElement
      ).click();
    });
    const btn = container.querySelector(
      '[data-testid="review-accept-analysis"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(onAccept).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await Promise.resolve();
    });
  });
});

describe('ReviewSurface reviewer states and failure branches', () => {
  it('shows outage reason, prior failures and authorized alternatives', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        reviewerStatus: {
          state: 'outage',
          attemptNumber: null,
          nextAttemptAt: null,
          failureCode: null,
          outageReason: 'reviewer down',
          priorFailures: [
            {
              invocationId: 'inv-1',
              failureCode: 'timeout',
              terminalAt: '2026-12-29T00:00:00.000Z',
            },
            { invocationId: 'inv-2', failureCode: null, terminalAt: null },
          ],
          authorizedAlternatives: ['alt-1'],
        },
      }),
    );
    await render();
    expect(container.textContent).toContain('reviewer outage: reviewer down');
    expect(container.textContent).toContain('inv-1 (timeout) at 2026-12-29T00:00:00.000Z');
    expect(container.textContent).toContain('inv-2');
    expect(container.textContent).toContain('Authorized alternatives: alt-1');
  });

  it('shows scheduled retry attempt and failure code', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        reviewerStatus: {
          state: 'scheduled_retry',
          attemptNumber: 2,
          nextAttemptAt: '2026-12-29T01:00:00.000Z',
          failureCode: 'timeout',
          outageReason: null,
          priorFailures: [],
          authorizedAlternatives: [],
        },
      }),
    );
    await render();
    expect(container.textContent).toContain('reviewer retry attempt 2 scheduled');
    expect(container.textContent).toContain('last failure: timeout');
  });

  it('shows reviewer active and exhausted cycle', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        cycle: { consumed: 4, effectiveBudget: 4, exhausted: true },
        reviewerStatus: { ...surface.reviewerStatus, state: 'active', attemptNumber: 1 },
      }),
    );
    await render();
    expect(container.textContent).toContain('reviewer active');
    expect(container.textContent).toContain('limit reached');
  });

  it('non-stale load failure shows retry affordance', async () => {
    mocked.mockRejectedValueOnce(new Error('boom'));
    await render();
    expect(container.querySelector('[data-testid="review-unavailable"]')).not.toBeNull();
  });

  it('stale error without readLink falls back to the canonical read link', async () => {
    const err = new Error('stale') as Error & { detail: unknown };
    err.detail = { reason: 'modified since' };
    mocked.mockRejectedValueOnce(err);
    await render();
    expect(container.textContent).toContain('modified since');
  });

  it('selecting a superseded proposal hides current-only accept controls', async () => {
    mocked.mockResolvedValue(surface);
    await render();
    await act(async () => {
      const select = container.querySelector(
        '[data-testid="review-proposal-picker"]',
      ) as HTMLSelectElement;
      select.value = 'p0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="review-accept-analysis"]')).toBeNull();
    expect(container.textContent).toContain('old analysis');
  });
});

describe('ReviewSurface optional-field branches', () => {
  it('renders without cycle, reviewer status or latest proposal', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        latestProposal: null,
        proposals: [],
        cycle: undefined,
        reviewerStatus: undefined,
        revisions: [],
      }),
    );
    await render();
    expect(container.querySelector('[data-testid="review-surface"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="review-proposal-picker"]')).toBeNull();
  });

  it('renders null analysis result, bare operations and scheduled retry without attempt', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        proposals: [
          {
            id: 'p1',
            status: 'proposed',
            proposalDigest: 'digest-1',
            analysisResult: null,
            analysisOnly: true,
            operations: [{ relPath: 'src/a.ts' }],
            checks: [{ id: 1, checkKind: 'lint', observedStatus: 'passed' }],
            reviews: [
              {
                id: 3,
                outcome: 'approved',
                verified: false,
                findings: 'not json',
                limitations: null,
              },
            ],
          },
        ],
        latestProposal: {
          id: 'p1',
          status: 'proposed',
          proposalDigest: 'digest-1',
          analysisOnly: true,
          operations: [{ relPath: 'src/a.ts' }],
          checks: [],
          reviews: [],
          verifiedApproved: false,
        },
        reviewerStatus: {
          state: 'scheduled_retry',
          attemptNumber: null,
          nextAttemptAt: null,
          failureCode: null,
          outageReason: null,
          priorFailures: [],
          authorizedAlternatives: [],
        },
      }),
    );
    await render();
    expect(container.textContent).toContain('src/a.ts');
    expect(container.textContent).not.toContain('reviewer retry attempt');
  });

  it('renders outage without reason and with no alternatives', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        reviewerStatus: {
          state: 'outage',
          attemptNumber: null,
          nextAttemptAt: null,
          failureCode: null,
          outageReason: null,
          priorFailures: [],
          authorizedAlternatives: [],
        },
      }),
    );
    await render();
    expect(container.textContent).toContain('reviewer outage');
    expect(container.textContent).toContain('Authorized alternatives: none');
  });
});

describe('ReviewSurface populated optional fields', () => {
  it('renders frozen revision, identified operation and retry without next attempt', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        revisions: [{ revision: 2, frozen: true, superseded: false, goal: 'new' }],
        proposals: [
          {
            id: 'p1',
            status: 'proposed',
            proposalDigest: 'digest-1',
            analysisOnly: true,
            operations: [
              { id: 1, relPath: 'src/a.ts', baseIdentity: 'abc', proposedIdentity: 'def' },
            ],
          },
        ],
        latestProposal: {
          id: 'p1',
          status: 'proposed',
          proposalDigest: 'digest-1',
          analysisOnly: true,
          operations: [
            { id: 1, relPath: 'src/a.ts', baseIdentity: 'abc', proposedIdentity: 'def' },
          ],
          checks: [],
          reviews: [],
          verifiedApproved: false,
        },
        reviewerStatus: {
          state: 'scheduled_retry',
          attemptNumber: 3,
          nextAttemptAt: null,
          failureCode: null,
          outageReason: null,
          priorFailures: [],
          authorizedAlternatives: [],
        },
      }),
    );
    await render();
    expect(container.textContent).toContain('(frozen)');
    expect(container.textContent).toContain('abc to def');
    expect(container.textContent).toContain('reviewer retry attempt 3 scheduled');
  });
});

describe('ReviewSurface history entry with undefined optional fields', () => {
  it('falls back for undefined checks, reviews, analysis and cycle', async () => {
    mocked.mockResolvedValue(
      asSurface({
        ...surface,
        cycle: undefined,
        proposals: [
          { id: 'p9', status: 'superseded', proposalDigest: 'digest-9', analysisOnly: true },
          {
            id: 'p1',
            status: 'proposed',
            proposalDigest: 'digest-1',
            analysisResult: undefined,
            analysisOnly: true,
            operations: undefined as never,
            checks: undefined as never,
            reviews: [
              {
                id: 9,
                outcome: 'changes_requested',
                verified: true,
                findings: '[{}]',
                limitations: null,
              },
            ],
          },
        ],
      }),
    );
    await render();
    const select = container.querySelector(
      '[data-testid="review-proposal-picker"]',
    ) as HTMLSelectElement;
    await act(async () => {
      select.value = 'p1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('Review cycles: 0 of 0');
    expect(container.textContent).toContain('[info]');
  });
});

it('shows application journal evidence when the proposal has a snapshot operation', async () => {
  const withJournal = {
    ...surface,
    latestProposal: { ...surface.latestProposal, snapshotOperationId: 'op-1' },
  } as unknown as ReviewSurfaceData;
  mocked.mockResolvedValue(withJournal);
  await render();
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="application-journal"]')?.textContent).toContain(
    'Changes verified',
  );
  expect(container.querySelector('[data-testid="application-journal"]')?.textContent).toContain(
    'a.txt: completed',
  );
  expect(container.querySelector('[data-testid="application-journal"]')?.textContent).toContain(
    'Git state: dirty',
  );
});

it('hides the journal panel when the journal request fails', async () => {
  const { getOperationJournal } = await import('../../src/client/runs-api.js');
  vi.mocked(getOperationJournal).mockRejectedValueOnce(new Error('no journal'));
  const withJournal = {
    ...surface,
    latestProposal: { ...surface.latestProposal, snapshotOperationId: 'op-1' },
  } as unknown as ReviewSurfaceData;
  mocked.mockResolvedValue(withJournal);
  await render();
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="application-journal"]')).toBeNull();
});
