/**
 * D6c draft hydration: a server draft arriving through initialDraft
 * after first mount fills untouched inputs, and local edits always win.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RunsPanel } from '../../src/client/RunsPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify({ runs: [] }), { status: 200 }),
    ) as unknown as typeof fetch,
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

function render(initialDraft?: { newGoal: string; answers: Record<string, string> }): void {
  act(() => {
    root?.render(
      createElement(RunsPanel, {
        cardId: 1,
        projectId: 1,
        busy: false,
        onSubmit: async () => undefined,
        refreshTick: 0,
        initialDraft,
      }),
    );
  });
}

function goalInput(): HTMLInputElement {
  return container.querySelector('#new-run-goal') as HTMLInputElement;
}

function answerInput(): HTMLInputElement {
  return container.querySelector('[data-testid="run-answer"]') as HTMLInputElement;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
}

function stubQuestionFetch(): void {
  const runBase = {
    id: 7,
    cardId: 1,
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/api/v1/runs?cardId=')) {
        return new Response(JSON.stringify({ runs: [runBase] }), { status: 200 });
      }
      if (url.includes('/api/v1/runs/7')) {
        return new Response(
          JSON.stringify({
            run: runBase,
            planRevisions: [],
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
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch,
  );
}

describe('RunsPanel draft hydration', () => {
  it('fills an untouched goal when a delayed draft arrives, then preserves local edits', async () => {
    render(undefined);
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(goalInput().value).toBe('');
    // Delayed first-open restore: initialDraft arrives after mount.
    render({ newGoal: 'restored goal', answers: {} });
    expect(goalInput().value).toBe('restored goal');
    // Local edit wins over a later (stale) draft prop.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(goalInput(), 'my edit');
      goalInput().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(goalInput().value).toBe('my edit');
    render({ newGoal: 'stale server goal', answers: {} });
    expect(goalInput().value).toBe('my edit');
  });

  it('hydrates an answer-only draft arriving after the question mounts, then preserves it across goal editing', async () => {
    stubQuestionFetch();
    const seen: Array<{ newGoal: string; answers: Record<string, string> }> = [];
    const renderWith = (initialDraft?: {
      newGoal: string;
      answers: Record<string, string>;
    }): void => {
      act(() => {
        root?.render(
          createElement(RunsPanel, {
            cardId: 1,
            projectId: 1,
            busy: false,
            onSubmit: async () => undefined,
            refreshTick: 0,
            initialDraft,
            onDraftChange: (draft) => {
              seen.push(draft);
            },
          }),
        );
      });
    };
    renderWith(undefined);
    await settle();
    await settle();
    expect(answerInput()).not.toBeNull();
    expect(answerInput().value).toBe('');
    // Delayed answer-only restore: the question was already mounted.
    renderWith({ newGoal: '', answers: { '7:3': 'restored answer' } });
    expect(answerInput().value).toBe('restored answer');
    // Editing the goal afterwards must not drop the restored answer.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(goalInput(), 'typed goal');
      goalInput().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(goalInput().value).toBe('typed goal');
    expect(answerInput().value).toBe('restored answer');
    expect(seen[seen.length - 1]).toMatchObject({
      newGoal: 'typed goal',
      answers: { '7:3': 'restored answer' },
    });
  });
});
