import { describe, expect, it } from 'vitest';
import { retainSelected } from '../../src/client/projection-api.js';
describe('retainSelected', () => {
  it('keeps selection by stable ID and clears when gone', () => {
    expect(retainSelected([{ cardId: 1 }, { cardId: 2 }], 2)).toBe(2);
    expect(retainSelected([{ cardId: 1 }], 2)).toBeNull();
    expect(retainSelected([], null)).toBeNull();
  });
});
