// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  currentNavigation,
  encodeNavigation,
  isDeniedKey,
  parseNavigation,
  restoreNavigation,
  sanitizeNavigation,
  writeNavigation,
} from '../../src/client/navigation.js';

describe('navigation window integration', () => {
  it('writes push and replace entries and reads them back', () => {
    writeNavigation({ view: 'metrics', projectId: 2 }, 'push');
    expect(currentNavigation()).toEqual({ view: 'metrics', projectId: 2 });
    expect(window.location.search).toBe('?view=metrics&projectId=2');
    writeNavigation({ view: 'board' }, 'replace');
    expect(currentNavigation()).toEqual({ view: 'board' });
  });
  it('restores scroll and focus, no-ops without focus/scroll', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const el = document.createElement('button');
    el.dataset.testid = 'target-1';
    document.body.appendChild(el);
    restoreNavigation({ scroll: 42, focus: 'target-1' });
    expect(scrollTo).toHaveBeenCalledWith(0, 42);
    expect(document.activeElement).toBe(el);
    restoreNavigation({});
    restoreNavigation({ focus: 'missing' });
    scrollTo.mockRestore();
    el.remove();
  });
  it('parses scroll=0 and rejects case-insensitive denied keys', () => {
    expect(parseNavigation('?view=board&scroll=0')).toEqual({ view: 'board', scroll: 0 });
    expect(parseNavigation('?view=board&PASSWORD=x&Token=y&view=metrics')).toEqual({
      view: 'metrics',
    });
    expect(isDeniedKey('Goal')).toBe(true);
    expect(isDeniedKey('view')).toBe(false);
  });
  it('sanitize drops unknown and bad-typed fields', () => {
    expect(
      sanitizeNavigation({
        view: 'card',
        projectId: -1,
        cardId: 3,
        scroll: 1.9,
        focus: 'ok-1',
        extra: 1,
      }),
    ).toEqual({ view: 'card', cardId: 3, scroll: 1, focus: 'ok-1' });
    expect(encodeNavigation({})).toBe('');
    expect(encodeNavigation({ view: 'board', scroll: 0 })).toBe('view=board&scroll=0');
  });
});

describe('sanitizeInitialUrl', () => {
  it('strips private params and hash, preserves safe filters', async () => {
    const { sanitizeInitialUrl } = await import('../../src/client/navigation.js');
    window.history.pushState({}, '', '/?view=metrics&token=secret&from=2026-01-01&model=claude');
    sanitizeInitialUrl();
    expect(window.location.search).toBe('?view=metrics&from=2026-01-01&model=claude');
    window.history.pushState({}, '', '/#view=operations&password=x');
    sanitizeInitialUrl();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?view=operations');
  });
});
