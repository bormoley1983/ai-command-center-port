/**
 * Client shell tests (F0 review item 7): src/client is instrumented and
 * exercised with real component tests in jsdom instead of being excluded
 * from coverage. The built-client delivery path stays covered by the
 * Playwright e2e suite and smoke:dist; these tests cover the component
 * logic (status polling, failure handling, bootstrap).
 *
 * F2: the signed-in shell now renders the real Board, so the shell tests
 * stub the full API surface the shell + board use (info, projects,
 * events, cards) through a URL-routing fetch stub. Board-specific
 * behaviour lives in tests/unit/board.test.tsx.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SignedInShell } from '../../src/client/SignedInShell.js';

// React 19 requires the act-environment flag for act() to run cleanly.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function renderShell(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(SignedInShell, { username: 'owner', onSignedOut: (): void => {} }));
  });
}

/** Flush pending microtasks inside act (promise continuations). */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function jsonResponse(payload: unknown, ok = true, status = 200): () => Promise<Response> {
  return async (): Promise<Response> =>
    ({
      ok,
      status,
      json: async () => payload,
    }) as Response;
}

/**
 * URL-routing fetch stub for the shell + board surface: /info answers
 * with `info`, the board's reads answer with empty lists/pages. Tests
 * that need richer board state use board.test.tsx's scripted router.
 */
function apiFetchRouter(info: unknown): (input: unknown) => Promise<Response> {
  return async (input: unknown): Promise<Response> => {
    const url = String(input);
    if (url.startsWith('/api/v1/projects')) {
      return jsonResponse({ projects: [] })();
    }
    if (url.startsWith('/api/v1/events')) {
      return jsonResponse({ events: [], nextCursor: 0 })();
    }
    if (url.startsWith('/api/v1/cards')) {
      return jsonResponse({ cards: [] })();
    }
    return jsonResponse(info)();
  };
}

describe('SignedInShell status polling (F0 logic, moved from App in F1)', () => {
  it('shows the connecting state before the first response', () => {
    vi.stubGlobal('fetch', apiFetchRouter({ version: '9.9.9' }));
    renderShell();
    expect(container.textContent).toContain('Connecting to API');
  });

  it('shows the online status with the API version', async () => {
    vi.stubGlobal(
      'fetch',
      apiFetchRouter({ name: 'AI Command Center Port', version: '9.9.9', apiVersion: 'v1' }),
    );
    renderShell();
    await flush();
    expect(container.textContent).toContain('API online (v9.9.9)');
  });

  it('falls back to "unknown" when the payload has no version', async () => {
    vi.stubGlobal('fetch', apiFetchRouter({}));
    renderShell();
    await flush();
    expect(container.textContent).toContain('API online (vunknown)');
  });

  it('shows the offline status with the error message when fetch fails', async () => {
    vi.stubGlobal('fetch', (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch);
    renderShell();
    await flush();
    expect(container.textContent).toContain('API offline: network down');
  });

  it('shows the offline status for a non-ok response', async () => {
    vi.stubGlobal('fetch', (async (): Promise<Response> =>
      jsonResponse({}, false, 503)()) as unknown as typeof fetch);
    renderShell();
    await flush();
    expect(container.textContent).toContain('API offline: API returned 503');
  });

  it('uses "unreachable" for non-Error rejections', async () => {
    vi.stubGlobal('fetch', (async () => {
      // biome-ignore lint: deliberately rejecting with a non-Error
      throw 'string failure';
    }) as unknown as typeof fetch);
    renderShell();
    await flush();
    expect(container.textContent).toContain('API offline: unreachable');
  });
});

describe('SignedInShell polling lifecycle', () => {
  it('polls again after the idle interval and stops after unmount', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(apiFetchRouter({ version: '1.0.0' }));
    vi.stubGlobal('fetch', fetchMock);

    renderShell();
    await flush();
    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(1);

    // The shell re-polls after 3s while mounted (board polling included).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    // Unmounting cancels the pending timers: no further polls happen.
    act(() => {
      root?.unmount();
    });
    root = undefined;
    const callsAfterUnmount = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterUnmount);
  });

  it('does not update state when unmounted before the response lands', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      (() =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })) as unknown as typeof fetch,
    );

    renderShell();
    // Unmount while the first fetch is still pending (cleanup path with
    // no timer yet — covers the cancelled guard and the timer-less cleanup).
    act(() => {
      root?.unmount();
    });
    root = undefined;

    resolveFetch?.({
      ok: true,
      status: 200,
      json: async () => ({ version: '2.0.0' }),
    } as unknown as Response);
    await flush();
    // No state update happened; the container is simply empty again.
    expect(container.textContent).not.toContain('API online');
  });
});

describe('main.tsx bootstrap', () => {
  it('renders the app into #root', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.stubGlobal('fetch', apiFetchRouter({ version: '9.9.9' }));
    vi.resetModules();
    await import('../../src/client/main.js');
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('AI Command Center');
    });
  });

  it('throws when the #root container is missing', async () => {
    document.body.innerHTML = '';
    vi.resetModules();
    await expect(import('../../src/client/main.js')).rejects.toThrow(
      /Root container #root not found/,
    );
  });
});

describe('SignedInShell view switching (F5-4 slice 8)', () => {
  it('switches between the board and the metrics dashboard and back', async () => {
    const projection = {
      tasks: [],
      projects: [],
      global: {
        projectId: undefined,
        runCount: 0,
        elapsedMs: 0,
        activeMs: 0,
        partialRunCount: 0,
        counts: { reviewCycles: 0, workerHandoffs: 0, retries: 0 },
        costs: { currencies: [], knownCount: 0, unknownCount: 0 },
        tokens: {
          prompt: { total: null, knownCount: 0, unknownCount: 0 },
          completion: { total: null, knownCount: 0, unknownCount: 0 },
          total: { total: null, knownCount: 0, unknownCount: 0 },
        },
      },
    };
    const router = apiFetchRouter({
      name: 'AI Command Center Port',
      version: '1.0.0',
      apiVersion: '1',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown): Promise<Response> => {
        const url = String(input);
        if (url.includes('/metrics/flow-issues')) {
          return jsonResponse({ issues: [] })();
        }
        if (url.includes('/metrics/projection')) {
          return jsonResponse(projection)();
        }
        return router(input);
      }),
    );
    renderShell();
    await flush();
    // The board is the default view; the dashboard is not mounted yet.
    expect(container.querySelector('[data-testid="metrics-dashboard"]')).toBeNull();
    // Switch to metrics: the dashboard mounts (its own state renders).
    const metricsButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="view-metrics"]',
    )!;
    act(() => metricsButton.click());
    await flush();
    expect(container.querySelector('[data-testid="metrics-dashboard"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="view-metrics"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    // Back to the board: the dashboard unmounts.
    const boardButton = container.querySelector<HTMLButtonElement>('[data-testid="view-board"]')!;
    act(() => boardButton.click());
    await flush();
    expect(container.querySelector('[data-testid="metrics-dashboard"]')).toBeNull();
  });
});

describe('SignedInShell keeps the Board mounted across view switches (F5-4 slice 8 round-1 P2)', () => {
  it('the board-view element is a stable instance; switching hides, never unmounts (draft state survives)', async () => {
    const projection = {
      tasks: [],
      projects: [],
      global: {
        projectId: undefined,
        runCount: 0,
        elapsedMs: 0,
        activeMs: 0,
        partialRunCount: 0,
        counts: { reviewCycles: 0, workerHandoffs: 0, retries: 0 },
        costs: { currencies: [], knownCount: 0, unknownCount: 0 },
        tokens: {
          prompt: { total: null, knownCount: 0, unknownCount: 0 },
          completion: { total: null, knownCount: 0, unknownCount: 0 },
          total: { total: null, knownCount: 0, unknownCount: 0 },
        },
      },
    };
    const router = apiFetchRouter({ version: '1.0.0' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown): Promise<Response> => {
        const url = String(input);
        if (url.includes('/metrics/flow-issues')) {
          return jsonResponse({ issues: [] })();
        }
        if (url.includes('/metrics/projection')) {
          return jsonResponse(projection)();
        }
        return router(input);
      }),
    );
    renderShell();
    await flush();
    const boardView = container.querySelector<HTMLElement>('[data-testid="board-view"]')!;
    expect(boardView).not.toBeNull();
    expect(boardView.hidden).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="view-metrics"]')!.click());
    await flush();
    expect(container.querySelector('[data-testid="board-view"]')).toBe(boardView);
    expect(boardView.hidden).toBe(true);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="view-board"]')!.click());
    await flush();
    expect(container.querySelector('[data-testid="board-view"]')).toBe(boardView);
    expect(boardView.hidden).toBe(false);
  });
});

describe('SignedInShell card deep links', () => {
  it('maps card URLs to the board and restores them on popstate', async () => {
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    vi.stubGlobal('fetch', apiFetchRouter({ version: '9.9.9' }));
    renderShell();
    for (let i = 0; i < 6; i += 1) {
      await flush();
    }
    const boardTab = container.querySelector('[data-testid="view-board"]') as HTMLElement | null;
    expect(boardTab?.getAttribute('aria-pressed')).toBe('true');
    expect(window.location.search).not.toContain('view=metrics');
    window.history.pushState({}, '', '/?view=board&projectId=2');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await flush();
    expect(
      container.querySelector('[data-testid="view-board"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    window.history.pushState({}, '', '/?view=card&projectId=1&cardId=11&runId=7');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await flush();
    expect(
      container.querySelector('[data-testid="view-board"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
  });
});
