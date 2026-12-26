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
});
