/**
 * P01 Board readiness banner: availability only (no probe verdict).
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Board } from '../../src/client/Board.js';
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

describe('Board provider readiness', () => {
  it('shows not-configured banner when LiteLLM is unavailable', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes('availability')) {
        return json({ providers: {}, litellm: { available: false } });
      }
      if (url.includes('/events')) {
        return json({ events: [], nextCursor: 0 });
      }
      return json({ projects: [] });
    }) as unknown as typeof fetch);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(Board));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="board-provider-readiness"]')?.textContent,
    ).toContain('No provider configured');
  });
});
