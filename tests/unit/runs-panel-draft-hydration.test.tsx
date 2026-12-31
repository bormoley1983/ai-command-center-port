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
});
