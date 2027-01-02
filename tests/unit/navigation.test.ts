import { describe, expect, it } from 'vitest';
import {
  encodeNavigation,
  parseNavigation,
  sanitizeNavigation,
  PRIVACY_DENIED_KEYS,
} from '../../src/client/navigation.js';

describe('navigation deep links', () => {
  it('encodes stable query deep link for card/run', () => {
    expect(encodeNavigation({ view: 'card', projectId: 3, cardId: 7, runId: 11 })).toBe(
      'view=card&projectId=3&cardId=7&runId=11',
    );
  });
  it('round-trips query and hash fallback', () => {
    expect(parseNavigation('?view=metrics&projectId=2')).toEqual({ view: 'metrics', projectId: 2 });
    expect(parseNavigation('', '#view=provider&cardId=5')).toEqual({ view: 'provider', cardId: 5 });
    expect(parseNavigation('?view=board', '#view=metrics')).toEqual({ view: 'board' });
  });
  it('rejects private/sensitive params (goal, paths, credentials)', () => {
    const p = parseNavigation(
      '?view=card&goal=secret-goal&path=/home/user&password=x&token=y&apiKey=z&cardId=4',
    );
    expect(p).toEqual({ view: 'card', cardId: 4 });
    expect(
      sanitizeNavigation({ view: 'board', goal: 'x', folder: '/x', password: 'p' } as never),
    ).toEqual({ view: 'board' });
    expect(PRIVACY_DENIED_KEYS).toContain('goal');
  });
  it('rejects invalid ids/views/focus and bad scroll', () => {
    expect(parseNavigation('?view=nope&projectId=-1&cardId=1.5&scroll=-5&focus=bad%20id')).toEqual(
      {},
    );
    expect(parseNavigation('?view=board&scroll=120&focus=card-detail')).toEqual({
      view: 'board',
      scroll: 120,
      focus: 'card-detail',
    });
  });
});
