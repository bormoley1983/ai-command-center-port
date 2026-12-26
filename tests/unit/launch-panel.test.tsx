/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LaunchModePanel } from '../../src/client/LaunchModePanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

function jsonResponse(payload: unknown, status = 200): Response {
  return { ok: status < 300, status, json: async () => payload } as Response;
}

vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
  calls.push({ url: String(input), init });
  if (String(input).endsWith('/launch-mode') && init?.method === 'PUT') {
    return jsonResponse({ ok: true, data: { projectId: 7, mode: 'yolo', revision: 2 } }, 201);
  }
  if (String(input).endsWith('/launch-mode')) {
    return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
  }
  if (String(input).endsWith('/launch-settings-summary')) {
    return jsonResponse({
      ok: true,
      data: {
        rows: [
          {
            field: 'model',
            inherited: 'none',
            requested: 'default',
            effective: 'none',
            reason: 'no provider',
          },
        ],
        workerModel: null,
        reviewerModel: null,
        localOnly: false,
        localOnlyProminent: true,
        providerConfigured: false,
        gitDetected: true,
        limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
      },
    });
  }
  if (String(input).endsWith('/task-launches')) {
    return jsonResponse(
      {
        ok: true,
        data: {
          receiptId: 'r-1',
          projectId: 7,
          cardId: 1,
          runId: 2,
          mode: 'manual',
          modeRevision: 1,
          placementOnly: true,
          planningIntentId: null,
          reason: 'provider-not-configured',
          settingsSummary: {},
          frozenRequest: {},
          createdAt: '2026-12-26T10:00:00.000Z',
        },
      },
      201,
    );
  }
  return jsonResponse({ ok: false }, 404);
});

afterEach(() => {
  if (root !== undefined) {
    act(() => root!.unmount());
  }
  root = undefined;
  container?.remove();
  calls.length = 0;
});

describe('LaunchModePanel local-only + planned', () => {
  it('shows the local-only notice and a planning-requested receipt', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'yolo', revision: 3 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'local-main',
            reviewerModel: 'local-main',
            localOnly: true,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      return jsonResponse(
        {
          ok: true,
          data: {
            receiptId: 'r-2',
            projectId: 7,
            cardId: 2,
            runId: 3,
            mode: 'yolo',
            modeRevision: 3,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
        },
        201,
      );
    }) as unknown as typeof fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(container.querySelector('[data-testid="local-only-notice"]')).toBeTruthy();
    const goal = container.querySelector('[data-testid="launch-goal"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(goal, 'Plan me');
      goal.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const plan = container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement;
    await act(async () => {
      plan.click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Planning requested',
    );
    vi.stubGlobal('fetch', original);
  });
});

describe('LaunchModePanel guards', () => {
  it('clicking the active mode is a no-op and a non-Error load failure uses the fallback message', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const callsBefore = calls.length;
    const manual = container.querySelector(
      '[data-testid="launch-mode-manual"]',
    ) as HTMLButtonElement;
    await act(async () => {
      manual.click();
    });
    expect(calls.length).toBe(callsBefore);
    root.unmount();
    root = undefined;
    container.remove();
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'boom';
      }),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    vi.stubGlobal('fetch', original);
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Server unreachable',
    );
  });
});

describe('LaunchModePanel error surfaces', () => {
  it('surfaces mode-switch and launch failures from a 500 response', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode') && init?.method === undefined) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'local-main',
            reviewerModel: 'local-main',
            localOnly: false,
            localOnlyProminent: false,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      return jsonResponse({ ok: false, error: { code: 'launch-error', message: 'boom' } }, 500);
    }) as unknown as typeof fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const yolo = container.querySelector('[data-testid="launch-mode-yolo"]') as HTMLButtonElement;
    await act(async () => {
      yolo.click();
    });
    vi.stubGlobal('fetch', original);
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain('boom');
  });
});

describe('LaunchModePanel', () => {
  it('blocks an empty goal with an error strip', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const save = container.querySelector('[data-testid="save-placement"]') as HTMLButtonElement;
    await act(async () => {
      save.click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Enter a goal',
    );
  });
  it('shows Manual default, switches mode, and reports placement-only receipts', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(container.querySelector('[data-testid="launch-mode-manual"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="launch-settings-summary"]')).toBeTruthy();

    const yolo = container.querySelector('[data-testid="launch-mode-yolo"]') as HTMLInputElement;
    await act(async () => {
      yolo.click();
    });
    expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true);

    const goal = container.querySelector('[data-testid="launch-goal"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(goal, 'Ship it');
      goal.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = container.querySelector('[data-testid="save-placement"]') as HTMLButtonElement;
    await act(async () => {
      save.click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Placement saved',
    );
  });
});
