// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HostPanel } from '../../src/client/HostPanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
const status = {
  host: {
    platform: 'win32',
    architecture: 'x64',
    loopbackOnly: true,
    lanEnabled: false,
    hostActionsAvailable: false,
    version: '0.1.0',
    browserSessionSeparate: true,
    limitations: ['LAN access is not enabled (R1); the server binds to loopback only.'],
    unavailableActions: [
      {
        id: 'restart-service',
        label: 'Restart service',
        reason:
          'Host process control is not exposed over HTTP; use the local service controls on this machine. LAN/host control requires explicit R1 enablement, which is not enabled.',
      },
    ],
  },
};
const releases = {
  releases: [
    { version: '0.1.0', date: '2027-01-02', notes: ['Initial host controls and release history.'] },
  ],
};
function stubFetch(statusOk = true): void {
  vi.stubGlobal('fetch', async (url: string): Promise<Response> => {
    if (url === '/api/v1/host/status') {
      return new Response(JSON.stringify(statusOk ? status : {}), {
        status: statusOk ? 200 : 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/v1/host/releases') {
      return new Response(JSON.stringify(releases), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected ${url}`);
  });
}
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stubFetch();
});
afterEach(() => {
  act(() => root?.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render(): Promise<void> {
  await act(async () => {
    root!.render(createElement(HostPanel));
  });
  await act(async () => {
    await Promise.resolve();
  });
}
describe('HostPanel (S17)', () => {
  it('distinguishes browser-only refresh from disabled host actions with reasons, and shows dated releases', async () => {
    await render();
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain(
      'Loopback only',
    );
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain(
      'LAN not enabled',
    );
    const restart = container.querySelector(
      '[data-testid="host-restart-service"]',
    ) as HTMLButtonElement;
    expect(restart.disabled).toBe(true);
    expect(restart.getAttribute('aria-describedby')).toBeTruthy();
    expect(
      container.querySelector(`#${restart.getAttribute('aria-describedby')}`)?.textContent,
    ).toContain('R1');
    const refresh = container.querySelector('[data-testid="host-refresh"]') as HTMLButtonElement;
    expect(refresh.disabled).toBe(false);
    expect(container.querySelector('[data-testid="browser-only-note"]')?.textContent).toContain(
      'browser only',
    );
    expect(
      container.querySelector('[data-testid="browser-only-note"]')?.textContent.toLowerCase(),
    ).toContain('does not change the host');
    expect(container.querySelector('[data-testid="release-0.1.0"]')?.textContent).toContain(
      '2027-01-02',
    );
    expect(container.querySelector('[data-testid="release-0.1.0"]')?.textContent).toContain(
      'Initial host controls',
    );
  });
  it('shows an error and retry instead of claiming host state on failure', async () => {
    stubFetch(false);
    await render();
    expect(container.querySelector('[data-testid="host-error"]')?.textContent).toContain(
      'Could not load host status',
    );
    expect(container.querySelector('[data-testid="host-retry"]')).not.toBeNull();
  });
  it('retry recovers and refresh re-loads after a failure', async () => {
    let fail = true;
    vi.stubGlobal('fetch', async (url: string): Promise<Response> => {
      if (url === '/api/v1/host/status') {
        return fail
          ? new Response('{}', { status: 500 })
          : new Response(JSON.stringify(status), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
      }
      return new Response(JSON.stringify(releases), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await render();
    fail = false;
    await act(async () => {
      (container.querySelector('[data-testid="host-retry"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="host-status"]')).not.toBeNull();
    await act(async () => {
      (container.querySelector('[data-testid="host-refresh"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain(
      'Loopback only',
    );
  });
  it('renders exposed / LAN-enabled wording when reported', async () => {
    const exposed = JSON.parse(JSON.stringify(status));
    exposed.host.loopbackOnly = false;
    exposed.host.lanEnabled = true;
    exposed.host.unavailableActions = [];
    vi.stubGlobal(
      'fetch',
      async (url: string): Promise<Response> =>
        new Response(JSON.stringify(url.includes('status') ? exposed : releases), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await render();
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain(
      'Network exposed',
    );
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain(
      'LAN enabled',
    );
  });
});

describe('HostPanel stale/error recovery (review d8bb9e4a)', () => {
  it('clears stale status and releases on a failed refresh and offers only Retry', async () => {
    await render();
    expect(container.querySelector('[data-testid="host-status"]')).not.toBeNull();
    // Now fail subsequent loads.
    vi.stubGlobal('fetch', async (): Promise<Response> => new Response('{}', { status: 500 }));
    await act(async () => {
      (container.querySelector('[data-testid="host-refresh"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="host-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="release-0.1.0"]')).toBeNull();
    expect(container.querySelector('[data-testid="host-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="host-refresh"]')).toBeNull();
    expect(container.querySelector('[data-testid="host-retry"]')).not.toBeNull();
  });
  it('disables Retry while a retry is in flight', async () => {
    stubFetch(false);
    await render();
    let resolveFetch: ((r: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      (_url: string): Promise<Response> =>
        new Promise((res) => {
          resolveFetch = res;
        }),
    );
    await act(async () => {
      (container.querySelector('[data-testid="host-retry"]') as HTMLButtonElement).click();
    });
    expect(
      (container.querySelector('[data-testid="host-retry"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    resolveFetch!(new Response('{}', { status: 500 }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="host-retry"]') as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

describe('HostPanel superseded responses', () => {
  it('ignores a stale first response when a refresh supersedes it', async () => {
    let statusCalls = 0;
    let resolveFirst: ((r: Response) => void) | undefined;
    const stale = { ...status, host: { ...status.host, version: '9.9.9' } };
    vi.stubGlobal('fetch', (url: string): Promise<Response> => {
      if (url.includes('/host/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return new Promise((res) => {
            resolveFirst = res;
          });
        }
        return Promise.resolve(new Response(JSON.stringify(status), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify(releases), { status: 200 }));
    });
    await render();
    await act(async () => {
      (container.querySelector('[data-testid="host-refresh"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain('0.1.0');
    resolveFirst!(new Response(JSON.stringify(stale), { status: 200 }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="host-status"]')?.textContent).toContain('0.1.0');
  });
});
