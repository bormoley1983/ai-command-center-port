/**
 * F2 idempotency unit tests: intent canonicalization + hashing (pure).
 * The ledger behaviour itself (duplicate -> original result, conflicting
 * intent -> 409) is covered in tests/integration/board-persistence.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  canonicalizeIntent,
  intentHash,
} from '../../src/server/board/idempotency.js';

describe('canonicalizeIntent', () => {
  it('sorts object keys recursively (key order is not part of the intent)', () => {
    expect(canonicalizeIntent({ b: 2, a: 1 })).toBe(canonicalizeIntent({ a: 1, b: 2 }));
    expect(canonicalizeIntent({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(canonicalizeIntent({ x: { b: 1, a: 2 }, y: 3 })).toBe(
      canonicalizeIntent({ y: 3, x: { a: 2, b: 1 } }),
    );
  });

  it('keeps array order significant', () => {
    expect(canonicalizeIntent([1, 2])).not.toBe(canonicalizeIntent([2, 1]));
    expect(canonicalizeIntent([{ a: 1, b: 2 }, 3])).toBe(canonicalizeIntent([{ b: 2, a: 1 }, 3]));
  });

  it('handles primitives and null/undefined', () => {
    expect(canonicalizeIntent('abc')).toBe('"abc"');
    expect(canonicalizeIntent(42)).toBe('42');
    expect(canonicalizeIntent(null)).toBe('null');
    expect(canonicalizeIntent(undefined)).toBe('null');
  });

  it('distinguishes different values under the same keys', () => {
    expect(canonicalizeIntent({ a: 1 })).not.toBe(canonicalizeIntent({ a: 2 }));
    expect(canonicalizeIntent({ a: 1 })).not.toBe(canonicalizeIntent({ a: '1' }));
  });
});

describe('intentHash', () => {
  it('is a stable 64-char hex digest', () => {
    const hash = intentHash({ projectId: 1, title: 'x' });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(intentHash({ title: 'x', projectId: 1 })).toBe(hash);
  });

  it('differs for different intents', () => {
    expect(intentHash({ a: 1 })).not.toBe(intentHash({ a: 2 }));
    expect(intentHash([1, 2])).not.toBe(intentHash([2, 1]));
  });
});

describe('MAX_IDEMPOTENCY_KEY_LENGTH', () => {
  it('matches the spike schema bound (128)', () => {
    expect(MAX_IDEMPOTENCY_KEY_LENGTH).toBe(128);
  });
});
