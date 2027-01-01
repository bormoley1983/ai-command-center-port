/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ProviderSettings } from '../../src/client/ProviderSettings.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
let handler: (url: string, init?: RequestInit) => Promise<Response>;
function json(payload: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => payload } as Response;
}
const base = {
  endpoint: 'http://127.0.0.1:4000',
  defaultModel: 'local-a',
  models: [
    { alias: 'local-a', classification: 'local', operatorConfirmedLocal: true },
    { alias: 'local-b', classification: 'local', operatorConfirmedLocal: true },
  ],
  roleOverrides: {},
  reviewerAlternatives: [],
  revision: 4,
  updatedAt: 't',
};
const availability = {
  providers: {
    codex: { state: 'unprobed', uiState: 'unprobed', probed: false },
    claude: { state: 'unprobed', uiState: 'unprobed', probed: false },
  },
  litellm: {
    available: true,
    destination: base.endpoint,
    transportLocation: 'loopback',
    classification: 'local',
  },
};
function render(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(ProviderSettings));
  });
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
function setSelect(testid: string, value: string): void {
  const el = container.querySelector(`[data-testid="${testid}"]`) as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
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
  vi.unstubAllGlobals();
});
async function click(testid: string): Promise<void> {
  await act(async () => {
    (container.querySelector(`[data-testid="${testid}"]`) as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
  });
}
describe('S09 remediation', () => {
  it('clearing a role override omits it and preserves other overrides', async () => {
    let putBody: unknown = null;
    const loaded = { ...base, roleOverrides: { worker: 'local-b', reviewer: 'local-b' } };
    handler = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'PUT') {
        putBody = JSON.parse(String(init.body));
        return json({
          settings: {
            ...loaded,
            roleOverrides: (putBody as { roleOverrides: unknown }).roleOverrides,
          },
          duplicate: false,
        });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings: loaded, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(
      (container.querySelector('[data-testid="provider-role-worker"]') as HTMLSelectElement).value,
    ).toBe('local-b');
    await act(async () => setSelect('provider-role-worker', ''));
    await click('provider-save-button');
    const ro = (putBody as { roleOverrides: Record<string, string> }).roleOverrides;
    expect(ro.worker).toBeUndefined();
    expect(ro.reviewer).toBe('local-b');
  });
  it('role-only edit during probe discards stale result', async () => {
    let resolveProbe!: (r: Response) => void;
    handler = async (url: string): Promise<Response> =>
      url.includes('probe')
        ? new Promise<Response>((res) => {
            resolveProbe = res;
          })
        : url.includes('availability')
          ? json(availability)
          : json({ settings: base, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="provider-test-button"]') as HTMLElement).click();
    });
    await act(async () => setSelect('provider-role-worker', 'local-b'));
    await act(async () => {
      resolveProbe(
        json({
          endpoint: base.endpoint,
          probedAt: 't',
          allRolesPermitted: false,
          extraAliasGates: [],
          checks: [],
          roles: [
            {
              role: 'worker',
              alias: 'local-a',
              classification: 'local',
              aliasAvailable: false,
              localOnlyAllowed: true,
              permitted: false,
              denialReason: 'stale denial',
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="provider-role-error-worker"]')).toBeNull();
    expect(
      (container.querySelector('[data-testid="provider-role-worker"]') as HTMLSelectElement).value,
    ).toBe('local-b');
  });
  it('rejection after a role change is discarded', async () => {
    let rejectProbe!: (r: Response) => void;
    handler = async (url: string): Promise<Response> =>
      url.includes('probe')
        ? new Promise<Response>((_res, rej) => {
            rejectProbe = rej;
          })
        : url.includes('availability')
          ? json(availability)
          : json({ settings: base, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="provider-test-button"]') as HTMLElement).click();
    });
    await act(async () => setSelect('provider-role-worker', 'local-b'));
    await act(async () => {
      rejectProbe(json({ code: 'x', message: 'stale boom' }, false, 502) as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Test failed');
  });
  it('editing a role after a denial clears the obsolete inline error', async () => {
    handler = async (url: string): Promise<Response> =>
      url.includes('probe')
        ? json({
            endpoint: base.endpoint,
            probedAt: 't',
            allRolesPermitted: false,
            extraAliasGates: [],
            checks: [],
            roles: [
              {
                role: 'worker',
                alias: 'local-b',
                classification: 'local',
                aliasAvailable: false,
                localOnlyAllowed: true,
                permitted: false,
                denialReason: 'alias not offered',
              },
            ],
          })
        : url.includes('availability')
          ? json(availability)
          : json({ settings: base, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => setSelect('provider-role-worker', 'local-b'));
    await click('provider-test-button');
    expect(container.querySelector('[data-testid="provider-role-error-worker"]')).not.toBeNull();
    await act(async () => setSelect('provider-role-worker', 'local-a'));
    expect(container.querySelector('[data-testid="provider-role-error-worker"]')).toBeNull();
  });
  it('does not attach a saved-alias denial to a different draft alias', async () => {
    const loaded = { ...base, roleOverrides: { worker: 'local-b' } };
    handler = async (url: string): Promise<Response> =>
      url.includes('probe')
        ? json({
            endpoint: base.endpoint,
            probedAt: 't',
            allRolesPermitted: false,
            extraAliasGates: [],
            checks: [],
            roles: [
              {
                role: 'worker',
                alias: 'local-b',
                classification: 'local',
                aliasAvailable: false,
                localOnlyAllowed: true,
                permitted: false,
                denialReason: 'alias not offered',
              },
            ],
          })
        : url.includes('availability')
          ? json(availability)
          : json({ settings: loaded, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(
      (container.querySelector('[data-testid="provider-role-worker"]') as HTMLSelectElement).value,
    ).toBe('local-b');
    await act(async () => setSelect('provider-role-worker', ''));
    await click('provider-test-button');
    expect(
      (container.querySelector('[data-testid="provider-role-worker"]') as HTMLSelectElement).value,
    ).toBe('');
    expect(container.querySelector('[data-testid="provider-role-error-worker"]')).toBeNull();
    expect(
      (
        container.querySelector('[data-testid="provider-role-worker"]') as HTMLSelectElement
      ).getAttribute('aria-describedby'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="provider-probe-failed"]')).not.toBeNull();
  });
});
