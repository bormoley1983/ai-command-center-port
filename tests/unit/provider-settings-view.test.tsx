/**
 * P01 ProviderSettings view (red-first): discovery after sign-in, bad
 * alias fix, stale-probe rejection, 409 draft preservation, missing host
 * key, both CLIs disabled. Fake fetch only — no network/provider calls.
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ProviderSettings } from '../../src/client/ProviderSettings.js';
import type { ProbeReport } from '../../src/client/provider-api.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
let handler: (url: string, init?: RequestInit) => Promise<Response>;
function json(payload: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => payload } as Response;
}
const settings = {
  endpoint: 'http://127.0.0.1:4000',
  defaultModel: 'local-a',
  models: [{ alias: 'local-a', classification: 'local', operatorConfirmedLocal: true }],
  roleOverrides: {},
  reviewerAlternatives: [],
  revision: 4,
  updatedAt: 't',
};
const availability = {
  providers: {
    codex: { state: 'unverified-authentication', uiState: 'unprobed', probed: false },
    claude: { state: 'unverified-authentication', uiState: 'unprobed', probed: false },
  },
  litellm: {
    available: true,
    destination: settings.endpoint,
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

function setSelect(testid: string, value: string): void {
  const el = container.querySelector(`[data-testid="${testid}"]`) as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
describe('ProviderSettings', () => {
  it('discovers saved settings and shows both CLIs disabled', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('availability') ? json(availability) : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).toContain('http://127.0.0.1:4000');
    expect(container.textContent).toContain('Optional CLIs disabled');
    expect(container.querySelector('[data-testid="provider-settings-form"]')).not.toBeNull();
  });
  it('prompts to choose a model when nothing is saved', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('availability') ? json(availability) : json({ settings: null, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).toContain('Choose a model to start planning.');
  });
  it('bad alias probe shows fix guidance, then recovery shows ready', async () => {
    let probeResult: ProbeReport = {
      endpoint: settings.endpoint,
      probedAt: 't',
      allRolesPermitted: false,
      extraAliasGates: [],
      checks: [
        { id: 'model-availability', status: 'unsupported', detail: 'model local-b not offered' },
      ],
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
    };
    handler = async (url): Promise<Response> =>
      url.includes('probe')
        ? json(probeResult)
        : url.includes('availability')
          ? json(availability)
          : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const probeBtn = container.querySelector(
      '[data-testid="provider-test-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      probeBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('local-b');
    expect(container.textContent).not.toContain('Ready for analysis');
    probeResult = {
      ...probeResult,
      allRolesPermitted: true,
      roles: [
        {
          role: 'worker',
          alias: 'local-a',
          classification: 'local',
          aliasAvailable: true,
          localOnlyAllowed: true,
          permitted: true,
        },
      ],
      checks: [{ id: 'model-availability', status: 'supported', detail: 'ok' }],
    };
    await act(async () => {
      probeBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Ready for analysis');
  });
  it('missing host key explains env var and offers retry', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('availability') ? json(availability) : json({ settings, hasApiKey: false });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).toContain('ACC_LITELLM_API_KEY');
    expect(container.querySelector('[data-testid="provider-test-button"]')).not.toBeNull();
  });
  it('stale probe arriving after an edit is ignored', async () => {
    let resolveProbe!: (r: Response) => void;
    handler = async (url): Promise<Response> => {
      if (url.includes('probe')) {
        return new Promise<Response>((res) => {
          resolveProbe = res;
        });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const probeBtn = container.querySelector(
      '[data-testid="provider-test-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      probeBtn.click();
    });
    const input = container.querySelector('[data-testid="provider-endpoint"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'http://127.0.0.1:4001');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      resolveProbe(
        json({
          endpoint: settings.endpoint,
          probedAt: 't',
          allRolesPermitted: true,
          extraAliasGates: [],
          checks: [],
          roles: [
            {
              role: 'worker',
              alias: 'local-a',
              classification: 'local',
              aliasAvailable: true,
              localOnlyAllowed: true,
              permitted: true,
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Ready for analysis');
  });
  it('load failure shows an alert', async () => {
    handler = async (): Promise<Response> =>
      json({ code: 'internal_error', message: 'boom' }, false, 500);
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).toContain('boom');
  });

  it('probe failure shows a test-failed message', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('probe')
        ? json({ code: 'x', message: 'probe boom' }, false, 502)
        : url.includes('availability')
          ? json(availability)
          : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    // Probe the draft alias the denial refers to.
    await act(async () => setSelect('provider-role-worker', 'local-b'));
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Test failed');
  });

  it('save with empty fields is refused locally', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('availability') ? json(availability) : json({ settings: null, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('required');
  });

  it('non-409 save failure shows the error and keeps the draft', async () => {
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        return json({ code: 'invalid', message: 'bad endpoint' }, false, 400);
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('bad endpoint');
  });

  it('an earlier probe cannot overwrite a later probe', async () => {
    const resolvers: Array<(r: Response) => void> = [];
    handler = async (url): Promise<Response> => {
      if (url.includes('probe')) {
        return new Promise<Response>((res) => {
          resolvers.push(res);
        });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const btn = container.querySelector(
      '[data-testid="provider-test-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.click();
      btn.click();
    });
    const ready = {
      endpoint: settings.endpoint,
      probedAt: 't',
      allRolesPermitted: true,
      extraAliasGates: [],
      checks: [],
      roles: [
        {
          role: 'worker',
          alias: 'local-a',
          classification: 'local',
          aliasAvailable: true,
          localOnlyAllowed: true,
          permitted: true,
        },
      ],
    };
    await act(async () => {
      resolvers[1]!(json(ready));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Ready for analysis');
    await act(async () => {
      resolvers[0]!(json({ ...ready, allRolesPermitted: false, roles: [] }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Ready for analysis');
  });

  it('editing alias, classification and confirmed-local marks dirty', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('availability') ? json(availability) : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const setVal = (el: Element, value: string): void => {
      const proto =
        el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    await act(async () => {
      setVal(container.querySelector('[data-testid="provider-alias"]')!, 'other');
      setVal(container.querySelector('[data-testid="provider-classification"]')!, 'cloud');
      const cb = container.querySelector(
        '[data-testid="provider-confirmed-local"]',
      ) as HTMLInputElement;
      cb.checked = false;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('Unsaved changes');
  });

  it('save preserves other models, overrides and retryConfig', async () => {
    const multi = {
      ...settings,
      models: [
        settings.models[0],
        { alias: 'second', classification: 'local', operatorConfirmedLocal: true },
      ],
      roleOverrides: { worker: 'second' },
      reviewerAlternatives: ['second'],
      retryConfig: { retryDelaysSeconds: [5], fallbackDelaySeconds: 60 },
    };
    let savedBody: Record<string, unknown> = {};
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ settings: { ...multi, revision: 5 }, duplicate: false });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings: multi, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((savedBody.models as unknown[]).length).toBe(2);
    expect(savedBody.roleOverrides).toEqual({ worker: 'second' });
    expect(savedBody.reviewerAlternatives).toEqual(['second']);
    expect(savedBody.retryConfig).toEqual({ retryDelaysSeconds: [5], fallbackDelaySeconds: 60 });
  });

  it('409 on save preserves the draft', async () => {
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        return json(
          { code: 'stale_settings_revision', message: 'Settings changed in another tab' },
          false,
          409,
        );
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const input = container.querySelector('[data-testid="provider-endpoint"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'http://127.0.0.1:4009');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="provider-endpoint"]') as HTMLInputElement).value,
    ).toBe('http://127.0.0.1:4009');
    expect(container.textContent).toContain('changed');
  });

  it('renders ready and not-ready probe results', async () => {
    const baseProbe = { endpoint: settings.endpoint, probedAt: 't', extraAliasGates: [] };
    let mode = 'ready';
    handler = async (url): Promise<Response> => {
      if (url.includes('probe')) {
        return mode === 'ready'
          ? json({
              ...baseProbe,
              allRolesPermitted: true,
              roles: [
                {
                  role: 'worker',
                  alias: 'primary',
                  classification: 'local',
                  aliasAvailable: true,
                  localOnlyAllowed: true,
                  permitted: true,
                  denialReason: '',
                },
              ],
              checks: [{ id: 'endpoint-reachable', status: 'supported', detail: 'ok' }],
            })
          : json({
              ...baseProbe,
              allRolesPermitted: false,
              roles: [
                {
                  role: 'worker',
                  alias: 'primary',
                  classification: 'local',
                  aliasAvailable: false,
                  localOnlyAllowed: true,
                  permitted: false,
                  denialReason: 'alias missing',
                },
              ],
              checks: [{ id: 'endpoint-reachable', status: 'unsupported', detail: 'down' }],
            });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="provider-ready"]')?.textContent).toContain(
      'worker (primary)',
    );
    mode = 'failed';
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="provider-probe-failed"]')?.textContent).toContain(
      'alias missing',
    );
    expect(container.querySelector('[data-testid="provider-probe-failed"]')?.textContent).toContain(
      'endpoint-reachable: down',
    );
  });

  it('first save with no loaded settings uses empty overrides', async () => {
    let savedBody: Record<string, unknown> = {};
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ settings: { ...settings, revision: 1 }, duplicate: false });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings: null, hasApiKey: false });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const setValue = (testId: string, value: string): void => {
      const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setValue('provider-endpoint', 'http://127.0.0.1:4000');
      setValue('provider-default-model', 'primary');
      setValue('provider-alias', 'primary');
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(savedBody.roleOverrides).toEqual({});
    expect(savedBody.reviewerAlternatives).toEqual([]);
    expect(savedBody.expectedRevision).toBe(0);
  });

  it('covers non-Error throws, empty models, probed CLIs and empty denial', async () => {
    // load throws a string -> fallback message
    handler = async (): Promise<Response> => {
      throw 'boom';
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).toContain('Cannot reach the server');
    act(() => {
      root?.unmount();
    });
    root = undefined;
    // settings present but no models; CLIs probed/supported
    handler = async (url): Promise<Response> =>
      url.includes('probe')
        ? ({
            ok: false,
            status: 502,
            json: async () => ({ code: 'x', message: 'probe down' }),
          } as Response)
        : url.includes('availability')
          ? json({
              providers: {
                codex: { state: 'ok', uiState: 'supported', probed: true },
                claude: { state: 'ok', uiState: 'supported', probed: true },
              },
              litellm: {
                available: true,
                destination: settings.endpoint,
                transportLocation: 'loopback',
                classification: 'local',
              },
            })
          : json({ settings: { ...settings, models: [] }, hasApiKey: null });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    expect(container.textContent).not.toContain('Optional CLIs disabled');
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Test failed');
    act(() => {
      root?.unmount();
    });
    root = undefined;
    // non-Error save rejection -> fallback; probe with empty denialReason
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        throw 'save-boom';
      }
      if (url.includes('probe')) {
        return json({
          endpoint: settings.endpoint,
          probedAt: 't',
          extraAliasGates: [],
          allRolesPermitted: false,
          checks: [],
          roles: [
            {
              role: 'worker',
              alias: 'primary',
              classification: 'local',
              aliasAvailable: true,
              localOnlyAllowed: true,
              permitted: false,
              denialReason: '',
            },
          ],
        });
      }
      return url.includes('availability')
        ? json(availability)
        : json({ settings, hasApiKey: true });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Save failed: Cannot reach the server');
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('is not permitted');
  });

  it('S09: role-matrix probe denial is shown adjacent to the role control', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('probe')
        ? json({
            endpoint: settings.endpoint,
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
                denialReason: 'alias not offered',
              },
            ],
          })
        : url.includes('availability')
          ? json(availability)
          : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const select = container.querySelector('[data-testid="provider-role-worker"]');
    expect(select).not.toBeNull();
    const row = select?.closest('[data-testid="provider-role-row-worker"]');
    expect(row?.querySelector('[data-testid="provider-role-error-worker"]')?.textContent).toContain(
      'alias not offered',
    );
    expect(select?.getAttribute('aria-describedby')).toContain('provider-role-error-worker');
  });

  it('S09: failed probe (HTTP error) retains entered endpoint and model', async () => {
    handler = async (url): Promise<Response> =>
      url.includes('probe')
        ? json({ code: 'x', message: 'probe boom' }, false, 502)
        : url.includes('availability')
          ? json(availability)
          : json({ settings, hasApiKey: true });
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const input = container.querySelector('[data-testid="provider-endpoint"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'http://127.0.0.1:4999');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-test-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="provider-endpoint"]') as HTMLInputElement).value,
    ).toBe('http://127.0.0.1:4999');
    expect(container.textContent).toContain('Test failed');
  });

  it('S09: role-matrix edits are saved, not discarded', async () => {
    let putBody: unknown = null;
    handler = async (url, init): Promise<Response> => {
      if (init?.method === 'PUT') {
        putBody = JSON.parse(String(init.body));
        return json({
          settings: {
            ...settings,
            roleOverrides: (putBody as { roleOverrides: unknown }).roleOverrides,
          },
          duplicate: false,
        });
      }
      return url.includes('availability')
        ? json(availability)
        : json({
            settings: {
              ...settings,
              models: [
                { alias: 'local-a', classification: 'local', operatorConfirmedLocal: true },
                { alias: 'local-b', classification: 'local', operatorConfirmedLocal: true },
              ],
            },
            hasApiKey: true,
          });
    };
    vi.stubGlobal('fetch', handler as unknown as typeof fetch);
    render();
    await flush();
    const select = container.querySelector(
      '[data-testid="provider-role-worker"]',
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, 'local-b');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="provider-save-button"]') as HTMLButtonElement
      ).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((putBody as { roleOverrides: Record<string, string> }).roleOverrides.worker).toBe(
      'local-b',
    );
  });
});
