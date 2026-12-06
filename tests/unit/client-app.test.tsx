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
import { SignedInShell } from '../../src/client/SignedInShell.js';
import { BoardSpike } from '../../src/client/BoardSpike.js';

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

describe('SignedInShell status polling (F0 logic, moved from App in F1)', () => {
  it('shows the connecting state before the first response', () => {
    vi.stubGlobal('fetch', jsonResponse({ version: '9.9.9' }));
    renderShell();
    expect(container.textContent).toContain('Connecting to API');
  });

  it('shows the online status with the API version', async () => {
    vi.stubGlobal(
      'fetch',
      jsonResponse({ name: 'AI Command Center Port', version: '9.9.9', apiVersion: 'v1' }),
    );
    renderShell();
    await flush();
    expect(container.textContent).toContain('API online (v9.9.9)');
  });

  it('falls back to "unknown" when the payload has no version', async () => {
    vi.stubGlobal('fetch', jsonResponse({}));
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
    vi.stubGlobal('fetch', jsonResponse({}, false, 503));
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
    const fetchMock = vi.fn(async () => jsonResponse({ version: '1.0.0' })());
    vi.stubGlobal('fetch', fetchMock);

    renderShell();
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

// ---------------------------------------------------------------------------
// BoardSpike (F0 review item 11): synthetic board + idempotent retry.
// ---------------------------------------------------------------------------

function renderBoardSpike(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(BoardSpike));
  });
}

interface SyncCall {
  url: string;
  body: Record<string, unknown>;
}

/** Stub fetch, routing every call through the scripted handler. */
function stubFetchRecording(
  handler: (body: Record<string, unknown>, callNumber: number) => Response | Promise<Response>,
): SyncCall[] {
  const calls: SyncCall[] = [];
  vi.stubGlobal('fetch', (async (input: unknown, init?: { body?: string }): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    return handler(body, calls.length);
  }) as unknown as typeof fetch);
  return calls;
}

function clickTestId(testId: string): void {
  const element = container.querySelector(`[data-testid="${testId}"]`);
  expect(element, `element ${testId} not found`).toBeTruthy();
  act(() => {
    element?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('BoardSpike representative interaction (K6)', () => {
  it('renders the synthetic board and moves a card on click', () => {
    renderBoardSpike();
    // card-1 starts in Backlog.
    expect(
      container.querySelector('[data-testid="column-Backlog"] [data-testid="card-card-1"]'),
    ).not.toBeNull();
    clickTestId('card-card-1');
    // The representative interaction moved it to Done.
    expect(
      container.querySelector('[data-testid="column-Done"] [data-testid="card-card-1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="column-Backlog"] [data-testid="card-card-1"]'),
    ).toBeNull();
    // Moving it again returns it to Backlog.
    clickTestId('card-card-1');
    expect(
      container.querySelector('[data-testid="column-Backlog"] [data-testid="card-card-1"]'),
    ).not.toBeNull();
  });
});

describe('BoardSpike failed-request-then-retry (K4/K2/K8)', () => {
  it('shows the error strip, retries the SAME requestId and recovers to one applied update', async () => {
    const calls = stubFetchRecording((body, callNumber) => {
      // Deterministic spike semantics: first attempt fails, retry applies.
      if (callNumber === 1) {
        return jsonResponse(
          { code: 'transient_failure', message: 'simulated transient failure' },
          false,
          503,
        )();
      }
      return jsonResponse({ requestId: body.requestId, applied: true, duplicate: false })();
    });

    renderBoardSpike();
    clickTestId('sync-button');
    await flush();

    // K8: inline error strip with the retryable message + request identity.
    const errorText = container.querySelector('[data-testid="sync-error"]')?.textContent ?? '';
    expect(errorText).toContain('simulated transient failure');
    expect(errorText).toContain('request ');

    clickTestId('retry-button');
    await flush();

    // Visible recovery + exactly one applied update (K4).
    expect(container.querySelector('[data-testid="sync-status"]')?.textContent).toContain('Synced');
    expect(container.querySelector('[data-testid="sync-count"]')?.textContent).toContain(
      'Applied updates: 1',
    );

    // Stable request identity: both attempts carried the SAME requestId,
    // sent same-origin (relative URL) to the spike endpoint.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('/api/v1/spike/sync');
    expect(calls[1].url).toBe('/api/v1/spike/sync');
    expect(calls[1].body.requestId).toBe(calls[0].body.requestId);
    expect(typeof calls[0].body.requestId).toBe('string');
    expect((calls[0].body.requestId as string).length).toBeGreaterThan(0);
  });

  it('never increments the applied counter for a duplicate replay', async () => {
    stubFetchRecording((_body, callNumber) => {
      if (callNumber === 1) {
        return jsonResponse({ code: 'transient_failure', message: 'failed' }, false, 503)();
      }
      // Server returns the ORIGINAL result (duplicate: true, applied: false).
      return jsonResponse({ requestId: 'x', applied: false, duplicate: true })();
    });

    renderBoardSpike();
    clickTestId('sync-button');
    await flush();
    clickTestId('retry-button');
    await flush();

    expect(container.querySelector('[data-testid="sync-status"]')?.textContent).toContain('Synced');
    expect(container.querySelector('[data-testid="sync-count"]')?.textContent).toContain(
      'Applied updates: 0',
    );
  });

  it('falls back to the status message when the error payload has none (and json() rejects)', async () => {
    stubFetchRecording(() => {
      return {
        ok: false,
        status: 503,
        json: async (): Promise<unknown> => {
          throw new Error('no body');
        },
      } as unknown as Response;
    });

    renderBoardSpike();
    clickTestId('sync-button');
    await flush();

    expect(container.querySelector('[data-testid="sync-error"]')?.textContent).toContain(
      'API returned 503',
    );
  });

  it('shows "unreachable" for non-Error rejections', async () => {
    vi.stubGlobal('fetch', (async (): Promise<Response> => {
      // biome-ignore lint: deliberately rejecting with a non-Error
      throw 'network down';
    }) as unknown as typeof fetch);

    renderBoardSpike();
    clickTestId('sync-button');
    await flush();

    expect(container.querySelector('[data-testid="sync-error"]')?.textContent).toContain(
      'unreachable',
    );
  });

  it('disables the action while the mutation is in flight (K2)', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      (() =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })) as unknown as typeof fetch,
    );

    renderBoardSpike();
    clickTestId('sync-button');

    const syncingButton = container.querySelector(
      '[data-testid="sync-button"]',
    ) as HTMLButtonElement;
    expect(syncingButton.disabled).toBe(true);
    expect(syncingButton.textContent).toContain('Syncing');

    resolveFetch?.(await jsonResponse({ requestId: 'r', applied: true, duplicate: false })());
    await flush();
    expect(container.querySelector('[data-testid="sync-status"]')?.textContent).toContain('Synced');
  });
});
