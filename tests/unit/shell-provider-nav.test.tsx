/**
 * P01 shell wiring: Provider setup nav renders the settings view.
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SignedInShell } from '../../src/client/SignedInShell.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: async () => payload }) as Response;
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
describe('SignedInShell provider nav', () => {
  it('opens Provider setup from the header nav', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes('provider/settings')) {
        return json({ settings: null, hasApiKey: true });
      }
      if (url.includes('provider/availability')) {
        return json({ providers: {}, litellm: { available: false } });
      }
      if (url.includes('/events')) {
        return json({ events: [], nextCursor: 0 });
      }
      if (url.includes('/projects')) {
        return json({ projects: [] });
      }
      return json({ name: 'app', version: '1.0.0', apiVersion: 'v1' });
    }) as unknown as typeof fetch);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SignedInShell, { username: 'owner', onSignedOut: (): void => {} }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      (container.querySelector('[data-testid="view-provider"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="provider-settings"]')).not.toBeNull();
  });
});
