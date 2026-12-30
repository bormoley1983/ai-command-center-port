// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
vi.mock('../../src/client/Board.js', () => ({ Board: (): null => null }));
import { SignedInShell } from '../../src/client/SignedInShell.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  vi.stubGlobal('fetch', async (url: string, _init?: RequestInit): Promise<Response> => {
    const body = (v: unknown): Response =>
      new Response(JSON.stringify(v), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (url === '/api/v1/info') {
      return body({ name: 'x', version: '0.1.0', apiVersion: 'v1' });
    }
    if (url === '/api/v1/session') {
      return body({ csrfToken: 'tok' });
    }
    if (url === '/api/v1/preferences/saved-replies') {
      return body({ savedReplies: [] });
    }
    if (url === '/api/v1/preferences/profile') {
      return body({
        profile: {
          displayName: '',
          portrait: null,
          language: 'en',
          colorChoice: 'default',
          reducedMotion: false,
          portraitVersion: 0,
          updatedAt: null,
        },
        release: { version: '0.1.0' },
      });
    }
    return body({});
  });
});
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});
describe('SignedInShell preferences view', () => {
  it('shows the Preferences view when its nav button is clicked', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(SignedInShell, { username: 'owner', onSignedOut: () => undefined }),
      );
    });
    await act(async () => {
      container
        .querySelector('[data-testid="view-preferences"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="preferences-panel"]')).not.toBeNull();
  });
});
