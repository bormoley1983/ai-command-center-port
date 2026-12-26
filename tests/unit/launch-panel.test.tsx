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
  window.sessionStorage.clear();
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
    vi.stubGlobal('confirm', () => true);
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
    vi.stubGlobal('confirm', () => true);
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

  it('Starts an existing card with its revision; a deliberate second Start uses a fresh key', async () => {
    window.sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 42, title: 'Persisted card', revision: 3 }],
        }),
      );
    });
    const start = container.querySelector('[data-testid="start-card-42"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    await act(async () => {
      start.click();
    });
    const launchCalls = calls.filter((c) => c.url.endsWith('/task-launches'));
    expect(launchCalls).toHaveLength(2);
    const firstBody = JSON.parse(String(launchCalls[0]!.init?.body));
    const secondBody = JSON.parse(String(launchCalls[1]!.init?.body));
    expect(firstBody).toMatchObject({ cardId: 42, expectedCardRevision: 3, startPlanning: true });
    expect(secondBody).toEqual(firstBody);
    // Completed launches retire the pending reference: distinct keys.
    expect(launchCalls[0]!.init?.headers).not.toEqual(launchCalls[1]!.init?.headers);
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
  });

  it('recovers a dropped launch response via the authenticated lookup on mount', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-abc');
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-recovered',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'r-recovered',
    );
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
    vi.stubGlobal('fetch', original);
  });

  it('cancels a YOLO switch without sending a switch request when confirm is declined', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    const yolo = container.querySelector('[data-testid="launch-mode-yolo"]') as HTMLInputElement;
    await act(async () => {
      yolo.click();
    });
    expect(calls.filter((c) => c.init?.method === 'PUT')).toHaveLength(0);
    expect(container.textContent).toContain('Manual');
    confirmSpy.mockRestore();
  });

  it('surfaces a launch error when the server rejects the request', async () => {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
        return jsonResponse({ ok: false, error: { message: 'Stale card revision' } }, 409);
      }
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    const start = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Stale card revision',
    );
  });

  it('renders the assignment line and surfaces a failed dispatch outcome', async () => {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'local-main',
            reviewerModel: 'local-main',
            coordinatorModel: 'local-main',
            settingsRevision: 4,
            assignment: { coordinator: 'local-main', worker: 'local-main', reviewer: 'local-main' },
            localOnly: true,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 2, retryWindowSeconds: 45 },
          },
        });
      }
      if (String(input).endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: {
              receiptId: 'r-dispatch',
              projectId: 7,
              cardId: 1,
              runId: 2,
              mode: 'manual',
              modeRevision: 1,
              placementOnly: false,
              planningIntentId: 9,
              settingsSummary: {},
              frozenRequest: {},
              createdAt: '2026-12-26T10:00:00.000Z',
            },
            dispatch: {
              planningIntentId: 9,
              runId: 2,
              dispatched: false,
              outcome: 'provider-failed',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    expect(container.querySelector('[data-testid="launch-assignment"]')?.textContent).toContain(
      'Coordinator: local-main',
    );
    const start = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Dispatch not completed (provider-failed)',
    );
  });

  it('renders unresolved assignment roles, held dispatch, and queue cards without an order', async () => {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: null,
            reviewerModel: null,
            coordinatorModel: null,
            assignment: { coordinator: null, worker: null, reviewer: null },
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: false,
            gitDetected: false,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (String(input).endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: {
              receiptId: 'r-held',
              projectId: 7,
              cardId: 1,
              runId: 2,
              mode: 'manual',
              modeRevision: 1,
              placementOnly: true,
              planningIntentId: 3,
              settingsSummary: {},
              frozenRequest: {},
              createdAt: '2026-12-26T10:00:00.000Z',
            },
            dispatch: { planningIntentId: 3, runId: 2, dispatched: false, held: true },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [
            { id: 2, title: 'Ordered', revision: 1, inQueue: true, queueOrder: 1 },
            { id: 1, title: 'Unordered', revision: 1, inQueue: true },
          ],
        }),
      );
    });
    const queue = container.querySelector('[data-testid="launch-queue"]')?.textContent ?? '';
    expect(queue.indexOf('Ordered')).toBeLessThan(queue.indexOf('Unordered'));
    expect(container.querySelector('[data-testid="launch-assignment"]')?.textContent).toContain(
      'unresolved',
    );
    const place = container.querySelector('[data-testid="place-card-1"]') as HTMLButtonElement;
    await act(async () => {
      place.click();
    });
    const receipt = container.querySelector('[data-testid="launch-receipt"]')?.textContent ?? '';
    expect(receipt).toContain('Placement saved');
    expect(receipt).toContain('Dispatch held');
  });

  it('shows a successful dispatch outcome when planning was submitted', async () => {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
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
      if (String(input).endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: {
              receiptId: 'r-ok',
              projectId: 7,
              cardId: 1,
              runId: 2,
              mode: 'manual',
              modeRevision: 1,
              placementOnly: false,
              planningIntentId: 3,
              settingsSummary: {},
              frozenRequest: {},
              createdAt: '2026-12-26T10:00:00.000Z',
            },
            dispatch: { planningIntentId: 3, runId: 2, dispatched: true },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    const start = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Dispatch: plan-submitted',
    );
  });

  it('keeps the pending reference when recovery fails (offline/500) instead of dropping it', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-keepme');
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        return jsonResponse({ ok: false, error: { message: 'Server exploded' } }, 500);
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(window.sessionStorage.getItem('launch-pending:7')).toBe('task-launch-keepme');
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Server exploded',
    );
  });

  it('after a failed recovery, a click retries recovery instead of POSTing a fresh launch', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-locked');
    let recoveryCalls = 0;
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        recoveryCalls += 1;
        if (recoveryCalls === 1) {
          return jsonResponse({ ok: false, error: { message: 'Offline' } }, 500);
        }
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-original',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: true,
            planningIntentId: null,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          planningIntentState: null,
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    expect(recoveryCalls).toBe(1);
    const start = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    expect(
      calls.filter((c) => c.init?.method === 'POST' && c.url.endsWith('/task-launches')),
    ).toHaveLength(0);
    expect(recoveryCalls).toBe(1);
    const cont = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont.click();
    });
    expect(recoveryCalls).toBe(2);
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'r-original',
    );
  });

  it('keeps the pending reference when recovery finds an unfinished intent', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-pending');
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-pending',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          planningIntentState: 'pending',
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(window.sessionStorage.getItem('launch-pending:7')).toBe('task-launch-pending');
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'r-pending',
    );
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'planning status: pending',
    );
  });

  it('500 then pending then Continue resumes by key, never a fresh launch', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-original');
    let recoveryCalls = 0;
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        recoveryCalls += 1;
        if (recoveryCalls === 1) {
          return jsonResponse({ ok: false, error: { message: 'Offline' } }, 500);
        }
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-original',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (String(input).endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-original',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          dispatch: { planningIntentId: 5, runId: 2, dispatched: true },
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    expect(recoveryCalls).toBe(1);
    const cont = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont.click();
    });
    expect(recoveryCalls).toBe(2);
    // Second click: continuation by key, not a fresh launch POST.
    const cont2 = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont2.click();
    });
    const continueCalls = calls.filter((c) => c.url.endsWith('/task-launches/continue'));
    expect(continueCalls).toHaveLength(1);
    expect(JSON.parse(String(continueCalls[0]!.init?.body))).toEqual({
      key: 'task-launch-original',
    });
    expect(
      calls.filter((c) => c.init?.method === 'POST' && c.url.endsWith('/task-launches')),
    ).toHaveLength(0);
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
  });

  it('Continue resumes a claimed-unsent recorded launch and retires on dispatch', async () => {
    window.sessionStorage.setItem('launch-pending:7', 'task-launch-claimed');
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).includes('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-claimed',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          planningIntentState: 'claimed',
          planningIntentUncertain: false,
        });
      }
      if (String(input).endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-claimed',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          dispatch: { planningIntentId: 5, runId: 2, dispatched: true, outcome: 'plan-submitted' },
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const cont = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont.click();
    });
    expect(calls.filter((c) => c.url.endsWith('/task-launches/continue'))).toHaveLength(1);
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
  });

  it('an uncertain create response keeps the reference and Continue only looks up', async () => {
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/task-launches') && init?.method === 'POST') {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-uncertain',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          duplicate: false,
          dispatch: { planningIntentId: 5, runId: 2, dispatched: false, outcome: 'uncertain' },
        });
      }
      if (String(input).includes('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: {
            receiptId: 'r-uncertain',
            projectId: 7,
            cardId: 1,
            runId: 2,
            mode: 'manual',
            modeRevision: 1,
            placementOnly: false,
            planningIntentId: 5,
            settingsSummary: {},
            frozenRequest: {},
            createdAt: '2026-12-26T10:00:00.000Z',
          },
          planningIntentState: 'claimed',
          planningIntentUncertain: true,
        });
      }
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Card', revision: 1 }],
        }),
      );
    });
    const start = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      start.click();
    });
    expect(window.sessionStorage.getItem('launch-pending:7')).not.toBeNull();
    const cont = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont.click();
    });
    expect(calls.filter((c) => c.url.endsWith('/task-launches/continue'))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes('/task-launches/recovery'))).toHaveLength(1);
  });

  it('existing-card Start uses the card draft goal, never the shared new-card field', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [
            { id: 1, title: 'Card B', revision: 1 },
            { id: 2, title: 'Drafted', revision: 1, draftGoal: 'Saved goal for two' },
          ],
        }),
      );
    });
    const goal = container.querySelector('[data-testid="launch-goal"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(goal, 'Unrelated A');
      goal.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const startB = container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement;
    await act(async () => {
      startB.click();
    });
    let launchCalls = calls.filter((c) => c.url.endsWith('/task-launches'));
    expect(JSON.parse(String(launchCalls[0]!.init?.body))).toMatchObject({
      cardId: 1,
      goal: 'Card B',
    });
    const placeTwo = container.querySelector('[data-testid="place-card-2"]') as HTMLButtonElement;
    await act(async () => {
      placeTwo.click();
    });
    launchCalls = calls.filter((c) => c.url.endsWith('/task-launches'));
    expect(JSON.parse(String(launchCalls[1]!.init?.body))).toMatchObject({
      cardId: 2,
      goal: 'Saved goal for two',
      startPlanning: false,
    });
  });

  it('shows the persisted queue in order and Place only does not start planning', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [
            { id: 2, title: 'Second', revision: 1, inQueue: true, queueOrder: 2 },
            { id: 1, title: 'First', revision: 1, inQueue: true, queueOrder: 1 },
            { id: 3, title: 'Unqueued', revision: 1, inQueue: false },
          ],
        }),
      );
    });
    const queue = container.querySelector('[data-testid="launch-queue"]')?.textContent ?? '';
    expect(queue.indexOf('First')).toBeLessThan(queue.indexOf('Second'));
    expect(queue).not.toContain('Unqueued');
    const place = container.querySelector('[data-testid="place-card-1"]') as HTMLButtonElement;
    await act(async () => {
      place.click();
    });
    const launchCalls = calls.filter((c) => c.url.endsWith('/task-launches'));
    expect(launchCalls).toHaveLength(1);
    expect(JSON.parse(String(launchCalls[0]!.init?.body))).toMatchObject({
      cardId: 1,
      startPlanning: false,
      inQueue: true,
    });
  });

  it('guards launches and mode switches while the initial load is pending', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', () => new Promise<Response>(() => undefined));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const goal = container.querySelector('[data-testid="launch-goal"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(goal, 'Early');
      goal.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const plan = container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement;
    await act(async () => {
      plan.click();
    });
    expect(calls.filter((c) => c.init?.method === 'POST').length).toBe(0);
    vi.stubGlobal('fetch', original);
  });

  it('labels the primary action as YOLO queue when YOLO is already enabled', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'yolo', revision: 5 } });
      }
      if (String(input).endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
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
      return jsonResponse({ ok: false }, 404);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    expect(container.querySelector('[data-testid="create-and-plan"]')?.textContent).toContain(
      'Queue for planning (YOLO)',
    );
    vi.stubGlobal('fetch', original);
  });

  it('cancelling the YOLO confirmation leaves the mode unchanged', async () => {
    vi.stubGlobal('confirm', () => false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7 }));
    });
    const callsBefore = calls.length;
    const yolo = container.querySelector('[data-testid="launch-mode-yolo"]') as HTMLInputElement;
    await act(async () => {
      yolo.click();
    });
    expect(calls.length).toBe(callsBefore);
  });
});
