/**
 * P03 RunsPanel Proceed control: renders only for a
 * release-approved-step next action and submits proceedRun with the
 * release id / expected run version. Test-evidence remediation only.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RunDetail, RunRecord } from '../../src/client/runs-api.js';

const hoisted = vi.hoisted(() => ({
  proceedRunMock: vi.fn(async () => ({ ok: true, data: { duplicate: false }, duplicate: false })),
  workerStepMock: vi.fn(async () => ({ ok: true, duplicate: false })),
  resumeWorkerStepMock: vi.fn(async () => ({ ok: true, duplicate: false })),
}));
const proceedRunMock = hoisted.proceedRunMock;
const workerStepMock = hoisted.workerStepMock;
const resumeWorkerStepMock = hoisted.resumeWorkerStepMock;
vi.mock('../../src/client/runs-api.js', () => ({
  listRuns: vi.fn(async () => ({ runs: [runFixture] })),
  getRun: vi.fn(async () => currentDetail),
  proceedRun: hoisted.proceedRunMock,
  requestWorkerStep: hoisted.workerStepMock,
  resumeWorkerStep: hoisted.resumeWorkerStepMock,
  getCycleCap: vi.fn(async () => ({ available: false })),
}));

import { RunsPanel } from '../../src/client/RunsPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const runFixture: RunRecord = {
  id: 1,
  cardId: 11,
  projectId: 1,
  goal: 'g',
  state: 'awaiting_plan_approval',
  stateVersion: 3,
  resumeState: null,
  resumeReason: null,
  createdAt: '2026-06-01T12:00:00.000Z',
  updatedAt: '2026-06-01T12:00:00.000Z',
  cycleExtension: 0,
};
let currentDetail: RunDetail = {
  run: runFixture,
  planRevisions: [],
  questions: [],
  decisions: [],
  failureReason: null,
  cycleCapPause: false,
  nextAction: { kind: 'release-approved-step', releaseId: 7, expectedRunVersion: 3 },
};
const defaultDetail = currentDetail;

let root: Root | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => {
    await root?.unmount();
  });
  container.remove();
  proceedRunMock.mockClear();
  workerStepMock.mockClear();
  currentDetail = defaultDetail;
});

describe('RunsPanel Proceed', () => {
  it('renders the Proceed control and submits proceedRun', async () => {
    const onSubmit = vi.fn(async (_label: string, run: (key: string) => Promise<void>) => {
      await run('k1');
    });
    await act(async () => {
      root!.render(
        createElement(RunsPanel, {
          cardId: 11,
          projectId: 1,
          busy: false,
          onSubmit,
          refreshTick: 0,
        }),
      );
    });
    const button = container.querySelector(
      '[data-testid="proceed-approved-plan"]',
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onSubmit).toHaveBeenCalledWith('proceed', expect.any(Function));
    expect(proceedRunMock).toHaveBeenCalledWith(1, 7, 3);
    expect(workerStepMock).toHaveBeenCalledTimes(1);
    expect(workerStepMock).toHaveBeenCalledWith(1, 7);
  });
});

describe('RunsPanel resume worker step', () => {
  it('renders resume control for released runs with no proposal and drives one worker step', async () => {
    currentDetail = {
      ...defaultDetail,
      run: { ...defaultDetail.run, state: 'executing' },
      nextAction: { kind: 'resume-worker-step', releaseId: 7 },
    };
    const onSubmit = vi.fn(async (_label: string, run: (key: string) => Promise<void>) => {
      await run('k1');
    });
    await act(async () => {
      root!.render(
        createElement(RunsPanel, {
          cardId: 11,
          projectId: 1,
          busy: false,
          onSubmit,
          refreshTick: 0,
        }),
      );
    });
    const button = container.querySelector(
      '[data-testid="resume-worker-step"]',
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(container.querySelector('[data-testid="proceed-approved-plan"]')).toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onSubmit).toHaveBeenCalledWith('resume-worker-step', expect.any(Function));
    expect(resumeWorkerStepMock).toHaveBeenCalledTimes(1);
    expect(resumeWorkerStepMock).toHaveBeenCalledWith(1, 7, undefined, undefined);
  });
});
