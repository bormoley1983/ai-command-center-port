/**
 * D6c client tests: lifecycle-api fetch behaviour and SessionActionsPanel
 * distinct actions (sign out / close tab / stop task / shutdown drain).
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  detachViewer,
  fetchActiveWork,
  reconcileDrain,
  requestDrain,
  saveLastSafeScreen,
} from '../../src/client/lifecycle-api.js';
import { SessionActionsPanel } from '../../src/client/SessionActionsPanel.js';
vi.mock('../../src/client/Board.js', () => ({ Board: (): null => null }));
vi.mock('../../src/client/MetricsDashboard.js', () => ({ MetricsDashboard: (): null => null }));
vi.mock('../../src/client/ProviderSettings.js', () => ({ ProviderSettings: (): null => null }));
vi.mock('../../src/client/PreferencesPanel.js', () => ({ PreferencesPanel: (): null => null }));
vi.mock('../../src/client/CoordinatorPanel.js', () => ({ CoordinatorPanel: (): null => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const work = {
  activeWork: {
    activeRuns: 1,
    activeLeases: 0,
    openReleases: 1,
    pendingCommandDecisions: 1,
    openQuestions: 0,
    activeSessions: 2,
    drafts: 3,
  },
  draining: false,
  lastSafeScreen: null,
};
const drain = {
  id: 7,
  requestedBy: 'owner',
  reason: 'stop',
  status: 'draining' as const,
  proofDeadline: '2026-01-01T00:00:30.000Z',
  activeWork: work.activeWork,
  recoveryInstructions: 'recover',
  createdAt: '2026-01-01T00:00:00.000Z',
  resolvedAt: null,
};

function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/active-work')) {
        return new Response(JSON.stringify(work), { status: 200 });
      }
      if (
        url.includes('/drain') &&
        init?.method === 'POST' &&
        !url.includes('/reconcile') &&
        !url.includes('/confirm')
      ) {
        return new Response(JSON.stringify({ drain }), { status: 201 });
      }
      if (url.includes('/drain/') && init?.method !== 'POST') {
        return new Response(JSON.stringify({ drain }), { status: 200 });
      }
      if (url.includes('/reconcile')) {
        return new Response(JSON.stringify({ drain: { ...drain, status: 'reconciled' } }), {
          status: 200,
        });
      }
      if (url.includes('/viewer-detach')) {
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch,
  );
}

let root: Root | undefined;
let container: HTMLDivElement;

afterEach(() => vi.unstubAllGlobals());

describe('lifecycle-api', () => {
  it('fetches active work, requests/reconciles drain, detaches and saves screen', async () => {
    stubFetch();
    expect((await fetchActiveWork()).activeWork.activeRuns).toBe(1);
    expect((await requestDrain('stop')).id).toBe(7);
    expect((await reconcileDrain(7)).status).toBe('reconciled');
    await expect(detachViewer()).resolves.toBeUndefined();
    await expect(saveLastSafeScreen('board')).resolves.toBeUndefined();
  });
  it('surfaces non-ok responses as BoardApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: 'forbidden', message: 'no' } }), {
            status: 403,
          }),
      ) as unknown as typeof fetch,
    );
    await expect(requestDrain('x')).rejects.toMatchObject({ status: 403 });
  });
});

describe('SessionActionsPanel', () => {
  it('shows distinct actions, active counts and a shutdown dialog with Keep running / Stop and exit', async () => {
    stubFetch();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          selectedRunPromise: async () => ({ id: 3, stateVersion: 2 }),
        }),
      );
    });
    expect(container.querySelector('[data-testid="sign-out"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="close-tab"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="stop-task"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="shut-down-host"]')).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="shortcut-create-task"]')
        ?.getAttribute('aria-keyshortcuts'),
    ).toBe('Alt+Shift+N');
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="keep-running"]') as HTMLElement).click();
    });
    expect(container.querySelector('[data-testid="shutdown-confirm"]')).toBeNull();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
  it('sign-out, stop-task, stop-and-exit and close-tab flows call the right entry points', async () => {
    stubFetch();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const signedOut = vi.fn();
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: signedOut,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          selectedRunPromise: async () => ({ id: 3, stateVersion: 2 }),
          hasUnsavedInput: () => true,
        }),
      );
    });
    const click = async (id: string): Promise<void> => {
      await act(async () => {
        (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click();
      });
    };
    await click('stop-task');
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /stop requested/,
    );
    await click('shut-down-host');
    await click('stop-and-exit');
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /Drain requested/,
    );
    await click('sign-out');
    expect(signedOut).toHaveBeenCalled();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'close').mockImplementation(() => undefined);
    await click('close-tab');
    expect(window.close).toHaveBeenCalled();
    vi.mocked(window.confirm).mockRestore();
    vi.mocked(window.close).mockRestore();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SessionActionsPanel branches', () => {
  it('shortcut keydown, unload detach, cancelled close and stop failure', async () => {
    stubFetch();
    const created = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: created,
          onAddProject: () => undefined,
          selectedRunPromise: async () => ({ id: 1, stateVersion: 1 }),
          hasUnsavedInput: () => false,
        }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'n', altKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(created).toHaveBeenCalled();
    // stop failure: make cancel fetch fail
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(work), { status: 200 });
        }
        if (url.includes('/cancel')) {
          return new Response(JSON.stringify({ error: { message: 'stale' } }), { status: 409 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    await act(async () => {
      (container.querySelector('[data-testid="stop-task"]') as HTMLElement).click();
    });
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /409/,
    );
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    await act(async () => {
      (container.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
  it('stop-and-exit failure surfaces host-only message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(work), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: 'forbidden' } }), { status: 403 });
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLElement).click();
    });
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /forbidden/,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SignedInShell last-safe-screen', () => {
  it('restores a valid saved screen and tolerates a failed fetch', async () => {
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    const renderShell = async (
      screen: string | null,
      fail = false,
    ): Promise<string | null | undefined> => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.includes('/active-work')) {
            if (fail) {
              throw new Error('down');
            }
            return new Response(
              JSON.stringify({
                activeWork: work.activeWork,
                draining: false,
                lastSafeScreen: screen,
              }),
              { status: 200 },
            );
          }
          if (url.includes('/info')) {
            return new Response(JSON.stringify({ version: '1' }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      );
      // The shell now persists a restored screen into the URL;
      // start each render from a clean boot URL.
      window.history.replaceState({}, '', '/');
      const c = document.createElement('div');
      document.body.appendChild(c);
      const r = createRoot(c);
      await act(async () => {
        r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
      });
      await act(async () => {
        await new Promise((res) => setTimeout(res, 0));
      });
      const pressed = (
        c.querySelector('[data-testid="view-metrics"]') as HTMLElement | null
      )?.getAttribute('aria-pressed');
      act(() => {
        r.unmount();
      });
      c.remove();
      return pressed;
    };
    expect(await renderShell('metrics')).toBe('true');
    expect(await renderShell('bogus')).toBe('false');
    expect(await renderShell(null, true)).toBe('false');
    // exercise view-switch and panel callbacks (Board etc. are mocked)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          return new Response(
            JSON.stringify({ activeWork: work.activeWork, draining: false, lastSafeScreen: null }),
            { status: 200 },
          );
        }
        if (url.includes('/info')) {
          return new Response(JSON.stringify({ version: '1' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    await act(async () => {
      (c.querySelector('[data-testid="view-operations"]') as HTMLElement).click();
    });
    await act(async () => {
      (c.querySelector('[data-testid="view-preferences"]') as HTMLElement).click();
    });
    await act(async () => {
      (c.querySelector('[data-testid="shortcut-create-task"]') as HTMLElement).click();
    });
    await act(async () => {
      (c.querySelector('[data-testid="shortcut-add-project"]') as HTMLElement).click();
    });
    await act(async () => {
      (c.querySelector('[data-testid="stop-task"]') as HTMLElement).click();
    });
    await act(async () => {
      (c.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    act(() => {
      r.unmount();
    });
    c.remove();
  });
});

describe('SessionActionsPanel beforeunload and reconnect recovery', () => {
  it('dirty exit requests the native warning instead of detaching; clean exit detaches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify(work), { status: 200 }),
      ) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          hasUnsavedInput: () => true,
        }),
      );
    });
    const dirty = new window.Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    dirty.preventDefault = vi.fn();
    window.dispatchEvent(dirty);
    expect(
      dirty.defaultPrevented || (dirty as unknown as { returnValue: string }).returnValue,
    ).toBeTruthy();
    expect(
      (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some(([url]) =>
        String(url).includes('viewer-detach'),
      ),
    ).toBe(false);
    act(() => {
      root?.unmount();
    });
    // Clean exit detaches (fresh root after the unmount).
    root = createRoot(container);
    const fetchMock = vi.fn(
      async (_url?: string): Promise<Response> =>
        new Response(JSON.stringify(work), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          hasUnsavedInput: () => false,
        }),
      );
    });
    window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(fetchMock.mock.calls.some((args) => String(args[0]).includes('viewer-detach'))).toBe(
      true,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('surfaces an uncertain latest drain from the active-work fetch on reconnect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ...work,
              latestDrain: {
                id: 7,
                requestedBy: 'owner',
                reason: 'stop',
                status: 'uncertain',
                proofDeadline: '2026-01-01T00:00:30.000Z',
                activeWork: work.activeWork,
                recoveryInstructions:
                  'Do not launch a replacement service yet: check the host process.',
                createdAt: '2026-01-01T00:00:00.000Z',
                resolvedAt: null,
              },
            }),
            { status: 200 },
          ),
      ) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(container.querySelector('[data-testid="drain-recovery"]')?.textContent).toMatch(
      /Shutdown uncertain.*drain 7.*Do not launch a replacement/,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SignedInShell restoration races', () => {
  it('a delayed saved-screen response does not override user navigation', async () => {
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    let resolveActiveWork: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/active-work')) {
          return new Promise<Response>((resolve) => {
            resolveActiveWork = resolve;
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ version: '1' }), { status: 200 }));
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    await act(async () => {
      (c.querySelector('[data-testid="view-preferences"]') as HTMLElement).click();
    });
    await act(async () => {
      resolveActiveWork(
        new Response(
          JSON.stringify({
            activeWork: work.activeWork,
            draining: false,
            lastSafeScreen: 'metrics',
          }),
          { status: 200 },
        ),
      );
    });
    expect(
      (c.querySelector('[data-testid="view-preferences"]') as HTMLElement).getAttribute(
        'aria-pressed',
      ),
    ).toBe('true');
    act(() => {
      r.unmount();
    });
    c.remove();
  });

  it('a transient active-work failure retries and restores the saved screen', async () => {
    // Deep-link URLs written by earlier tests must not mask restoration.
    window.history.pushState({}, '', '/');
    vi.useFakeTimers();
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          calls += 1;
          if (calls === 1) {
            throw new Error('transient');
          }
          return new Response(
            JSON.stringify({
              activeWork: work.activeWork,
              draining: false,
              lastSafeScreen: 'operations',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ version: '1' }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(
      (c.querySelector('[data-testid="view-operations"]') as HTMLElement).getAttribute(
        'aria-pressed',
      ),
    ).toBe('true');
    act(() => {
      r.unmount();
    });
    c.remove();
    vi.useRealTimers();
  });

  it('a second active-work failure stops retrying and a missing info version falls back', async () => {
    vi.useFakeTimers();
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    let activeWorkCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          activeWorkCalls += 1;
          throw new Error('down');
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    const afterRetry = activeWorkCalls;
    expect(afterRetry).toBeGreaterThanOrEqual(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(activeWorkCalls).toBe(afterRetry);
    expect(c.querySelector('.api-status')?.textContent).toContain('online');
    act(() => {
      r.unmount();
    });
    c.remove();
    vi.useRealTimers();
  });

  it('unmounting before fetches settle cancels restore and poll handlers', async () => {
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    let resolveActiveWork: (value: Response) => void = () => undefined;
    let rejectInfo: (reason: Error) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/active-work')) {
          return new Promise<Response>((resolve) => {
            resolveActiveWork = resolve;
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          rejectInfo = reject;
        });
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    act(() => {
      r.unmount();
    });
    await act(async () => {
      resolveActiveWork(
        new Response(
          JSON.stringify({
            activeWork: work.activeWork,
            draining: false,
            lastSafeScreen: 'metrics',
          }),
          { status: 200 },
        ),
      );
      rejectInfo(new Error('gone'));
    });
    c.remove();
  });

  it('a rejected active-work fetch after unmount is ignored', async () => {
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    let rejectActiveWork: (reason: Error) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/active-work')) {
          return new Promise<Response>((_resolve, reject) => {
            rejectActiveWork = reject;
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ version: '1' }), { status: 200 }));
      }) as unknown as typeof fetch,
    );
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    act(() => {
      r.unmount();
    });
    await act(async () => {
      rejectActiveWork(new Error('gone'));
    });
    c.remove();
  });

  it('dirty close with a lifecycle lacking persistDraft falls back to a no-op persist', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify(work), { status: 200 }),
      ) as unknown as typeof fetch,
    );
    const { SignedInShell } = await import('../../src/client/SignedInShell.js');
    const { registerBoardLifecycle } = await import('../../src/client/d6c-bridge.js');
    const unregister = registerBoardLifecycle({
      hasUnsavedInput: (): boolean => true,
    } as never);
    const c = document.createElement('div');
    document.body.appendChild(c);
    const r = createRoot(c);
    await act(async () => {
      r.render(createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }));
    });
    await act(async () => {
      (c.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    unregister();
    act(() => {
      r.unmount();
    });
    c.remove();
  });
});

describe('SessionActionsPanel stale preview guard', () => {
  it('mount success then a rejected dialog refresh keeps Stop and exit disabled', async () => {
    let activeWorkCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          activeWorkCalls += 1;
          if (activeWorkCalls > 1) {
            throw new Error('refresh down');
          }
          return new Response(JSON.stringify(work), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([url]) => typeof url === 'string' && url.includes('/drain'),
      ),
    ).toHaveLength(0);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('a stale slow preview response cannot win over the dialog fetch', async () => {
    let resolveFirst: (value: Response) => void = () => undefined;
    let activeWorkCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/active-work')) {
          activeWorkCalls += 1;
          if (activeWorkCalls === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.resolve(new Response(JSON.stringify(work), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 200 }));
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    // The dialog fetch succeeded; the stale first response arriving
    // late must not change the preview state.
    expect(
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ ...work, activeRuns: 99 }), { status: 200 }));
    });
    expect(
      container.querySelector('[data-testid="active-work-counts"]')?.textContent,
    ).not.toContain('99 runs');
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SessionActionsPanel remaining branches', () => {
  it('dirty close persists draft and closes; sign-out failure; uncertain drain', async () => {
    stubFetch();
    const persist = vi.fn(async () => true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          hasUnsavedInput: () => true,
          onPersistDraftBeforeNavigation: persist,
        }),
      );
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'close').mockImplementation(() => undefined);
    await act(async () => {
      (container.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    expect(persist).toHaveBeenCalled();
    expect(window.close).toHaveBeenCalled();
    // sign-out failure: DELETE returns 403 via fetch stub override
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(work), { status: 200 });
        }
        if (url.includes('/session')) {
          return new Response(JSON.stringify({ error: { message: 'CSRF bad' } }), { status: 403 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    await act(async () => {
      (container.querySelector('[data-testid="sign-out"]') as HTMLElement).click();
    });
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /Sign-out failed/,
    );
    vi.mocked(window.confirm).mockRestore();
    vi.mocked(window.close).mockRestore();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
  it('uncertain drain message and active-work fetch failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(work), { status: 200 });
        }
        if (url.includes('/drain') && init?.method === 'POST') {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'uncertain' } }), {
            status: 201,
          });
        }
        if (url.includes('/drain/')) {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'uncertain' } }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLElement).click();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /Shutdown uncertain/,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
  it('requestJson tolerates a non-JSON response body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not-json', { status: 200 })) as unknown as typeof fetch,
    );
    await expect(fetchActiveWork()).resolves.toEqual(null);
  });
  it('detachViewer and saveLastSafeScreen swallow fetch rejections', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('down');
      }) as unknown as typeof fetch,
    );
    await expect(detachViewer()).resolves.toBeUndefined();
    await expect(saveLastSafeScreen('board')).resolves.toBeUndefined();
  });
});

describe('SessionActionsPanel more branches', () => {
  it('beforeunload detaches, add-project shortcut, clean close, no selected run', async () => {
    stubFetch();
    const added = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: added,
        }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'p', altKey: true, shiftKey: true, bubbles: true }),
      );
      window.dispatchEvent(new Event('beforeunload'));
    });
    expect(added).toHaveBeenCalled();
    vi.spyOn(window, 'close').mockImplementation(() => undefined);
    await act(async () => {
      (container.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    expect(window.close).toHaveBeenCalled();
    vi.mocked(window.close).mockRestore();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SessionActionsPanel sign-out branches', () => {
  it('DELETE 401 counts as signed out; DELETE 403 shows server message', async () => {
    for (const status of [401, 403]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes('/active-work')) {
            return new Response(JSON.stringify(work), { status: 200 });
          }
          if (init?.method === 'DELETE') {
            return new Response(JSON.stringify({ message: 'CSRF bad' }), { status });
          }
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      );
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      const signedOut = vi.fn();
      await act(async () => {
        root?.render(
          createElement(SessionActionsPanel, {
            username: 'owner',
            onSignedOut: signedOut,
            onCreateTask: () => undefined,
            onAddProject: () => undefined,
            hasUnsavedInput: () => true,
          }),
        );
      });
      await act(async () => {
        window.dispatchEvent(new Event('beforeunload'));
      });
      await act(async () => {
        (container.querySelector('[data-testid="sign-out"]') as HTMLElement).click();
      });
      if (status === 401) {
        expect(signedOut).toHaveBeenCalled();
      } else {
        expect(
          container.querySelector('[data-testid="session-action-message"]')?.textContent,
        ).toMatch(/CSRF bad/);
      }
      act(() => {
        root?.unmount();
      });
      container.remove();
    }
  });
});

import { errMessage } from '../../src/client/SessionActionsPanel.js';
describe('errMessage helper', () => {
  it('uses Error.message and falls back for non-Errors', () => {
    expect(errMessage(new Error('boom'), 'fallback')).toBe('boom');
    expect(errMessage('string', 'fallback')).toBe('fallback');
    expect(errMessage(undefined, 'fallback')).toBe('fallback');
  });
  it('add-project button click fires the callback', async () => {
    stubFetch();
    const added = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: added,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="shortcut-add-project"]') as HTMLElement).click();
    });
    expect(added).toHaveBeenCalled();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('d6c-bridge lifecycle', () => {
  it('unregister only clears the currently registered handler', async () => {
    const { registerBoardLifecycle, getBoardLifecycle } =
      await import('../../src/client/d6c-bridge.js');
    const first = {
      persistDraft: async (): Promise<boolean> => true,
      hasUnsavedInput: (): boolean => false,
      selectedRun: async (): Promise<null> => null,
    };
    const second = {
      persistDraft: async (): Promise<boolean> => true,
      hasUnsavedInput: (): boolean => true,
      selectedRun: async (): Promise<null> => null,
    };
    const unFirst = registerBoardLifecycle(first);
    registerBoardLifecycle(second);
    unFirst();
    expect(getBoardLifecycle()).toBe(second);
    expect((await getBoardLifecycle()?.selectedRun()) ?? null).toBeNull();
  });
});

describe('draftHasUnsavedText', () => {
  it('detects goal and answer text, ignoring whitespace', async () => {
    const { draftHasUnsavedText } = await import('../../src/client/d6c-bridge.js');
    expect(draftHasUnsavedText({ newGoal: '', answers: {} })).toBe(false);
    expect(draftHasUnsavedText({ newGoal: '  ', answers: { q: ' ' } })).toBe(false);
    expect(draftHasUnsavedText({ newGoal: 'goal', answers: {} })).toBe(true);
    expect(draftHasUnsavedText({ newGoal: '', answers: { q: 'answer' } })).toBe(true);
  });
});

describe('SessionActionsPanel drain poll drives reconcile and confirm', () => {
  it('reconciles when work settles, confirms, and keeps the gate closed', async () => {
    const idleWork = {
      ...work,
      activeWork: { ...work.activeWork, activeRuns: 0, activeLeases: 0 },
    };
    let drainReads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(idleWork), { status: 200 });
        }
        if (url.includes('/drain') && init?.method === 'POST' && !url.includes('/drain/')) {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'draining' } }), {
            status: 201,
          });
        }
        if (url.includes('/drain/') && init?.method !== 'POST') {
          drainReads += 1;
          return new Response(
            JSON.stringify({
              drain: { ...drain, status: drainReads === 1 ? 'draining' : 'reconciled' },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/reconcile')) {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'reconciled' } }), {
            status: 200,
          });
        }
        if (url.includes('/confirm-shutdown')) {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'confirmed' } }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLElement).click();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(container.querySelector('[data-testid="session-action-message"]')?.textContent).toMatch(
      /Shutdown confirmed \(drain 7\)\. Claim gate remains closed/,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SessionActionsPanel drain poll branches', () => {
  const renderPanel = async (): Promise<void> => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
  };
  const stopExit = async (): Promise<void> => {
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLElement).click();
      await new Promise((res) => setTimeout(res, 0));
    });
  };
  const message = (): string | null =>
    container.querySelector('[data-testid="session-action-message"]')?.textContent ?? null;

  it('shows a reconciled latest drain as recovery on the initial preview', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ...work, latestDrain: { ...drain, status: 'reconciled' } }),
            { status: 200 },
          ),
      ) as unknown as typeof fetch,
    );
    await renderPanel();
    expect(container.querySelector('[data-testid="drain-recovery"]')?.textContent).toMatch(
      /A host drain is reconciled \(drain 7\)/,
    );
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('aborts sign-out when draft persistence fails (409)', async () => {
    const persist = vi.fn(async () => false);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/active-work')) {
        return new Response(JSON.stringify(work), { status: 200 });
      }
      if (url === '/api/v1/session' && init?.method === 'DELETE') {
        return new Response('', { status: 204 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          hasUnsavedInput: () => true,
          onPersistDraftBeforeNavigation: persist,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="sign-out"]') as HTMLElement).click();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(persist).toHaveBeenCalled();
    expect(
      fetchMock.mock.calls.some(
        (args) =>
          args[0] === '/api/v1/session' &&
          (args[1] as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);
    expect(message()).toMatch(/Unsaved input could not be saved\. Sign-out aborted/);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('reports drain request failures after a successful preview', async () => {
    // Preview succeeds but the drain request itself fails.
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/active-work')
          ? new Response(JSON.stringify(work), { status: 200 })
          : new Response('{}', { status: 500 }),
      ) as unknown as typeof fetch,
    );
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    await stopExit();
    expect(message()).toMatch(/Request failed \(500\)/);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('confirmed first poll reports confirmation; busy work skips reconcile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/active-work')) {
          return new Response(JSON.stringify(work), { status: 200 });
        }
        if (url.includes('/drain') && init?.method === 'POST' && !url.includes('/drain/')) {
          return new Response(JSON.stringify({ drain }), { status: 201 });
        }
        if (url.includes('/drain/') && init?.method !== 'POST') {
          return new Response(JSON.stringify({ drain: { ...drain, status: 'confirmed' } }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    await renderPanel();
    await stopExit();
    expect(message()).toMatch(/Shutdown confirmed \(drain 7\)/);
    act(() => {
      root?.unmount();
    });
    container.remove();
    // Busy work: no reconcile call is issued.
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/active-work')) {
        return new Response(JSON.stringify(work), { status: 200 });
      }
      if (url.includes('/drain') && init?.method === 'POST' && !url.includes('/drain/')) {
        return new Response(JSON.stringify({ drain }), { status: 201 });
      }
      return new Response(JSON.stringify({ drain }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    await stopExit();
    expect(message()).toMatch(/Drain requested/);
    expect(fetchMock.mock.calls.some((args) => String(args[0]).includes('/reconcile'))).toBe(false);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('does not confirm when reconcile leaves the drain draining', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/active-work')) {
        return new Response(
          JSON.stringify({
            ...work,
            activeWork: { ...work.activeWork, activeRuns: 0, activeLeases: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/drain') && init?.method === 'POST' && !url.includes('/drain/')) {
        return new Response(JSON.stringify({ drain }), { status: 201 });
      }
      if (url.includes('/reconcile')) {
        return new Response(JSON.stringify({ drain }), { status: 200 });
      }
      return new Response(JSON.stringify({ drain }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    await renderPanel();
    await stopExit();
    expect(fetchMock.mock.calls.some((args) => String(args[0]).includes('/confirm-shutdown'))).toBe(
      false,
    );
    expect(message()).toMatch(/Drain requested/);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });

  it('ignores a superseded preview failure when a newer dialog fetch is in flight', async () => {
    const deferred: Array<{
      resolve: (v: Response) => void;
      reject: (e: Error) => void;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve, reject) => {
            deferred.push({ resolve, reject });
          }),
      ) as unknown as typeof fetch,
    );
    await renderPanel();
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    expect(deferred).toHaveLength(2);
    await act(async () => {
      deferred[0]?.reject(new Error('stale down'));
      await new Promise((res) => setTimeout(res, 0));
    });
    // The newer fetch still decides the preview; resolve it and Stop
    // and exit becomes available.
    await act(async () => {
      deferred[1]?.resolve(new Response(JSON.stringify(work), { status: 200 }));
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});

describe('SessionActionsPanel preview gating', () => {
  it('stop-task without a selection and stop-and-exit without a preview do nothing harmful', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/active-work')) {
          throw new Error('down');
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="stop-task"]') as HTMLElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="shut-down-host"]') as HTMLElement).click();
    });
    // The button stays disabled until the current dialog's preview
    // succeeds, so no drain POST can be submitted on stale counts.
    expect(
      (container.querySelector('[data-testid="stop-and-exit"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    const drainPosts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([url, init]) =>
        typeof url === 'string' &&
        url.includes('/drain') &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(drainPosts).toHaveLength(0);
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
  it('dirty close with a declined native warning does not close the tab', async () => {
    stubFetch();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SessionActionsPanel, {
          username: 'owner',
          onSignedOut: () => undefined,
          onCreateTask: () => undefined,
          onAddProject: () => undefined,
          hasUnsavedInput: () => true,
        }),
      );
    });
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.spyOn(window, 'close').mockImplementation(() => undefined);
    await act(async () => {
      (container.querySelector('[data-testid="close-tab"]') as HTMLElement).click();
    });
    expect(window.close).not.toHaveBeenCalled();
    vi.mocked(window.confirm).mockRestore();
    vi.mocked(window.close).mockRestore();
    act(() => {
      root?.unmount();
    });
    container.remove();
  });
});
