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
}));

import { getReviewSurface } from '../../src/client/runs-api.js';
const mocked = vi.mocked(getReviewSurface);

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

  it('stale pin shows reason, read link and focuses heading', async () => {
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
    expect(document.activeElement).toBe(container.querySelector('[data-testid="review-heading"]'));
  });
});
