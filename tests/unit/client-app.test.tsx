/**
 * Client shell tests (F0 review item 7): src/client is instrumented and
 * exercised with real component tests in jsdom instead of being excluded
 * from coverage. The built-client delivery path stays covered by the
 * Playwright e2e suite and smoke:dist; these tests cover the component
 * logic (status polling, failure handling, bootstrap).
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../../src/client/App.js';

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

function renderApp(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(App));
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

describe('App status polling', () => {
  it('shows the connecting state before the first response', () => {
    vi.stubGlobal('fetch', jsonResponse({ version: '9.9.9' }));
    renderApp();
    expect(container.textContent).toContain('Connecting to API');
  });

  it('shows the online status with the API version', async () => {
    vi.stubGlobal(
      'fetch',
      jsonResponse({ name: 'AI Command Center Port', version: '9.9.9', apiVersion: 'v1' }),
    );
    renderApp();
    await flush();
    expect(container.textContent).toContain('API online (v9.9.9)');
  });

  it('falls back to "unknown" when the payload has no version', async () => {
    vi.stubGlobal('fetch', jsonResponse({}));
    renderApp();
    await flush();
    expect(container.textContent).toContain('API online (vunknown)');
  });

  it('shows the offline status with the error message when fetch fails', async () => {
    vi.stubGlobal('fetch', (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch);
    renderApp();
    await flush();
    expect(container.textContent).toContain('API offline: network down');
  });

  it('shows the offline status for a non-ok response', async () => {
    vi.stubGlobal('fetch', jsonResponse({}, false, 503));
    renderApp();
    await flush();
    expect(container.textContent).toContain('API offline: API returned 503');
  });

  it('uses "unreachable" for non-Error rejections', async () => {
    vi.stubGlobal('fetch', (async () => {
      // biome-ignore lint: deliberately rejecting with a non-Error
      throw 'string failure';
    }) as unknown as typeof fetch);
    renderApp();
    await flush();
    expect(container.textContent).toContain('API offline: unreachable');
  });
});

describe('App polling lifecycle', () => {
  it('polls again after the idle interval and stops after unmount', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => jsonResponse({ version: '1.0.0' })());
    vi.stubGlobal('fetch', fetchMock);

    renderApp();
    await flush();
    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(1);

    // The K1 placeholder re-polls after 3s while mounted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    // Unmounting cancels the pending timer: no further polls happen.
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

    renderApp();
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
    vi.stubGlobal('fetch', jsonResponse({ version: '9.9.9' }));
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
