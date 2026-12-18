/**
 * F5-4 slice 4 — pure cost aggregation by currency.
 *
 * Covered: per-currency sums with known/unknown counts, multiple
 * currencies, missing usage, missing prices, invalid cost values,
 * invalid currency codes, mixed known/unknown records, deterministic
 * ordering, and the empty input. UNKNOWN is never presented as zero.
 */
import { describe, expect, it } from 'vitest';
import {
  aggregateCosts,
  isKnownCostRecord,
  type CostRecord,
} from '../../src/server/metrics/costs.js';

function known(currency: string, cost: number): CostRecord {
  return { status: 'reported', cost, currency };
}
function missingUsage(): CostRecord {
  return { status: 'missing', cost: null, currency: null };
}
function invalidCost(): CostRecord {
  return { status: 'invalid-cost', cost: null, currency: null };
}
function invalidCurrency(): CostRecord {
  return { status: 'invalid-currency', cost: 1.5, currency: 'usd' };
}

describe('isKnownCostRecord', () => {
  it('a reported record with a finite non-negative cost and a valid code is known', () => {
    expect(isKnownCostRecord(known('USD', 2.5))).toBe(true);
  });

  it('zero cost is a known value (not unknown)', () => {
    expect(isKnownCostRecord(known('EUR', 0))).toBe(true);
  });

  it('missing usage, invalid cost and invalid currency are NOT known', () => {
    expect(isKnownCostRecord(missingUsage())).toBe(false);
    expect(isKnownCostRecord(invalidCost())).toBe(false);
    expect(isKnownCostRecord(invalidCurrency())).toBe(false);
  });

  it('defensively refuses bad values even when status claims reported', () => {
    expect(isKnownCostRecord({ status: 'reported', cost: -1, currency: 'USD' })).toBe(false);
    expect(isKnownCostRecord({ status: 'reported', cost: Number.NaN, currency: 'USD' })).toBe(
      false,
    );
    expect(
      isKnownCostRecord({ status: 'reported', cost: Number.POSITIVE_INFINITY, currency: 'USD' }),
    ).toBe(false);
    expect(isKnownCostRecord({ status: 'reported', cost: 1, currency: 'usd' })).toBe(false);
    expect(isKnownCostRecord({ status: 'reported', cost: 1, currency: 'US' })).toBe(false);
    expect(isKnownCostRecord({ status: 'reported', cost: null, currency: 'USD' })).toBe(false);
    expect(isKnownCostRecord({ status: 'reported', cost: 1, currency: null })).toBe(false);
  });
});

describe('aggregateCosts', () => {
  it('sums separately BY CURRENCY with known/unknown counts', () => {
    const result = aggregateCosts([known('USD', 1.5), known('USD', 2.25), known('EUR', 4)]);
    expect(result.currencies).toEqual([
      { currency: 'EUR', total: 4, knownCount: 1, unknownCount: 0 },
      { currency: 'USD', total: 3.75, knownCount: 2, unknownCount: 0 },
    ]);
    expect(result.knownCount).toBe(3);
    expect(result.unknownCount).toBe(0);
  });

  it('unknown records (missing usage / invalid cost / invalid currency) are counted, never zero-as-fact', () => {
    const result = aggregateCosts([missingUsage(), invalidCost(), invalidCurrency()]);
    expect(result.currencies).toEqual([]);
    expect(result.knownCount).toBe(0);
    expect(result.unknownCount).toBe(3);
  });

  it('an unknown cost with a valid currency attributes the unknown to that currency', () => {
    const result = aggregateCosts([
      known('USD', 2),
      { status: 'invalid-cost', cost: null, currency: 'USD' },
    ]);
    expect(result.currencies).toEqual([
      { currency: 'USD', total: 2, knownCount: 1, unknownCount: 1 },
    ]);
    expect(result.unknownCount).toBe(1);
  });

  it('a reported record with a missing price (cost null, currency present) is unknown, not zero-as-fact', () => {
    // The actual provider shape: a valid usage object with a currency but
    // no price. The currency bucket exists (the unknown is attributable)
    // but the total is an explicit UNKNOWN (null), never a numeric zero.
    const record: CostRecord = { status: 'reported', cost: null, currency: 'USD' };
    const result = aggregateCosts([record]);
    expect(result.currencies).toEqual([
      { currency: 'USD', total: null, knownCount: 0, unknownCount: 1 },
    ]);
    expect(result.unknownCount).toBe(1);
  });

  it('an unknown-only bucket has an explicit null total, never numeric zero', () => {
    const result = aggregateCosts([{ status: 'invalid-cost', cost: null, currency: 'EUR' }]);
    expect(result.currencies[0].total).toBeNull();
  });

  it('a mixed bucket keeps the numeric known subtotal alongside the unknown count', () => {
    const result = aggregateCosts([
      known('USD', 3),
      { status: 'invalid-cost', cost: null, currency: 'USD' },
    ]);
    expect(result.currencies[0].total).toBe(3);
  });

  it('a reported zero cost keeps the numeric zero total (a reported zero is fact)', () => {
    const result = aggregateCosts([known('USD', 0)]);
    expect(result.currencies[0].total).toBe(0);
  });

  it('an overflowing sum of individually valid costs is an explicit unavailable total, counts retained, JSON-serializable', () => {
    const result = aggregateCosts([known('USD', Number.MAX_VALUE), known('USD', Number.MAX_VALUE)]);
    // The finite sum overflows: the total becomes explicitly unavailable
    // (null) rather than Infinity (which JSON would serialize as null
    // without explanation); the structured counts still describe the records.
    expect(result.knownCount).toBe(2);
    expect(result.currencies).toEqual([
      { currency: 'USD', total: null, knownCount: 2, unknownCount: 0 },
    ]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('overflow is STICKY per currency: a later known cost never resurrects a numeric subtotal (and order does not matter)', () => {
    // Overflow last: the two MAX_VALUEs overflow; the third cost must not
    // take the empty-subtotal branch and report a partial numeric total.
    const overflowLast = aggregateCosts([
      known('USD', Number.MAX_VALUE),
      known('USD', Number.MAX_VALUE),
      known('USD', 1),
    ]);
    expect(overflowLast.currencies).toEqual([
      { currency: 'USD', total: null, knownCount: 3, unknownCount: 0 },
    ]);
    expect(overflowLast.knownCount).toBe(3);
    // Same inputs with the small cost first: identical result — the
    // unavailable-total decision must not depend on input order.
    const overflowFirst = aggregateCosts([
      known('USD', 1),
      known('USD', Number.MAX_VALUE),
      known('USD', Number.MAX_VALUE),
    ]);
    expect(overflowFirst.currencies).toEqual(overflowLast.currencies);
    expect(overflowFirst.knownCount).toBe(3);
    // Sticky overflow is per-currency: other currencies still aggregate.
    const mixed = aggregateCosts([
      known('USD', Number.MAX_VALUE),
      known('USD', Number.MAX_VALUE),
      known('EUR', 2),
      known('EUR', 3),
    ]);
    expect(mixed.currencies).toEqual([
      { currency: 'EUR', total: 5, knownCount: 2, unknownCount: 0 },
      { currency: 'USD', total: null, knownCount: 2, unknownCount: 0 },
    ]);
  });

  it('overflow availability depends only on the cost MULTISET, not the input order (canonical ascending-order sum)', () => {
    // Reviewer's permutation: MAX_VALUE + four costs of 2**969. Summed in
    // input order with MAX_VALUE first, the smaller additions round away
    // (finite MAX_VALUE); smaller-first the subtotal 2**971 plus MAX_VALUE
    // overflows. The canonical policy sums each currency's known costs in
    // ascending order, so both permutations give the SAME explicit
    // unavailable total and the same counts.
    const small = 2 ** 969;
    const maxFirst = aggregateCosts([
      known('USD', Number.MAX_VALUE),
      known('USD', small),
      known('USD', small),
      known('USD', small),
      known('USD', small),
    ]);
    const smallFirst = aggregateCosts([
      known('USD', small),
      known('USD', small),
      known('USD', small),
      known('USD', small),
      known('USD', Number.MAX_VALUE),
    ]);
    expect(maxFirst.currencies).toEqual([
      { currency: 'USD', total: null, knownCount: 5, unknownCount: 0 },
    ]);
    expect(maxFirst.knownCount).toBe(5);
    expect(smallFirst.currencies).toEqual(maxFirst.currencies);
    expect(smallFirst.knownCount).toBe(5);
    expect(JSON.parse(JSON.stringify(maxFirst))).toEqual(maxFirst);
    // A finite multiset is also order-independent and numeric.
    const a = aggregateCosts([known('EUR', 1), known('EUR', 2), known('EUR', 3)]);
    const b = aggregateCosts([known('EUR', 3), known('EUR', 1), known('EUR', 2)]);
    expect(a.currencies).toEqual(b.currencies);
    expect(a.currencies[0].total).toBe(6);
  });

  it('missing and invalid-currency records stay GLOBAL-unknown even when they carry a syntactically valid code', () => {
    const result = aggregateCosts([
      known('USD', 5),
      { status: 'missing', cost: null, currency: 'USD' },
      { status: 'invalid-currency', cost: 2, currency: 'USD' },
    ]);
    // Only the global unknown count changes; the USD bucket is untouched.
    expect(result.currencies).toEqual([
      { currency: 'USD', total: 5, knownCount: 1, unknownCount: 0 },
    ]);
    expect(result.unknownCount).toBe(2);
  });

  it('missing usage has no currency and stays global-unknown only', () => {
    const result = aggregateCosts([known('EUR', 1), missingUsage()]);
    expect(result.currencies).toEqual([
      { currency: 'EUR', total: 1, knownCount: 1, unknownCount: 0 },
    ]);
    expect(result.unknownCount).toBe(1);
  });

  it('invalid currency is unattributable — unknown without a currency bucket', () => {
    const result = aggregateCosts([invalidCurrency()]);
    expect(result.currencies).toEqual([]);
    expect(result.unknownCount).toBe(1);
  });

  it('mixed known and unknown across multiple currencies', () => {
    const result = aggregateCosts([
      known('USD', 1),
      known('USD', 2),
      known('EUR', 3),
      known('EUR', 4),
      missingUsage(),
      { status: 'invalid-cost', cost: null, currency: 'USD' }, // USD, cost unknown
      { status: 'invalid-cost', cost: null, currency: 'EUR' }, // EUR, cost unknown
      invalidCurrency(), // cost 1.5 but currency not attributable
      known('ILS', 0), // zero cost is known
    ]);
    expect(result.currencies).toEqual([
      { currency: 'EUR', total: 7, knownCount: 2, unknownCount: 1 },
      { currency: 'ILS', total: 0, knownCount: 1, unknownCount: 0 },
      { currency: 'USD', total: 3, knownCount: 2, unknownCount: 1 },
    ]);
    expect(result.knownCount).toBe(5);
    expect(result.unknownCount).toBe(4);
  });

  it('an empty input aggregates to empty with zero counts', () => {
    expect(aggregateCosts([])).toEqual({ currencies: [], knownCount: 0, unknownCount: 0 });
  });

  it('currency buckets are sorted for deterministic output', () => {
    const result = aggregateCosts([
      known('USD', 1),
      known('AAA', 1),
      known('ZZZ', 1),
      known('MMM', 1),
    ]);
    expect(result.currencies.map((c) => c.currency)).toEqual(['AAA', 'MMM', 'USD', 'ZZZ']);
  });

  it('defensive: a reported record with a bad cost value counts as unknown in its currency', () => {
    const result = aggregateCosts([
      { status: 'reported', cost: -5, currency: 'USD' },
      { status: 'reported', cost: Number.NaN, currency: 'USD' },
    ]);
    expect(result.currencies).toEqual([
      { currency: 'USD', total: null, knownCount: 0, unknownCount: 2 },
    ]);
    expect(result.unknownCount).toBe(2);
  });
});
