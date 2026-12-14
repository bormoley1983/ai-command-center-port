/**
 * F5-4 metrics — pure cost aggregation by currency (plan F5-4 slice 4,
 * spec M0-10: "validate costs and sum separately BY CURRENCY, including
 * known/unknown counts"; missing usage and prices surface as UNKNOWN,
 * never zero-as-fact).
 *
 * Pure computation over usage records; reading durable state is the
 * projection layer's job (slice 5), not this module's.
 *
 * A record is KNOWN only when it carries a finite non-negative cost AND
 * an ISO-4217-style three-letter currency code AND its recorded status
 * is `reported`. The module re-validates cost/currency defensively: a
 * `reported` record with a bad value (negative, NaN, Infinity, malformed
 * code) is treated as unknown rather than trusted — the same refuse-
 * unvalidated-numbers rule as `src/server/provider/usage.ts`.
 *
 * Attribution rules (documented so they are never a silent guess):
 * - Known records sum into their currency's bucket.
 * - A cost-side unknown (status `invalid-cost`, or a `reported` record
 *   whose cost fails re-validation) with a VALID currency attributes the
 *   unknown count to that currency's bucket (the cost is unknown, the
 *   currency is not).
 * - A currency-side unknown (status `missing` or `invalid-currency`, or a
 *   malformed code) is GLOBAL-unknown only, EVEN WHEN the record retains
 *   a syntactically valid code: the recorded status is the authority on
 *   what failed, so an unattributable cost is never folded into a
 *   currency's bucket.
 * - Unknown counts are NEVER added to a currency total.
 *
 * Total representation (never zero-as-fact, always JSON-serializable):
 * - `total` is `null` (explicit UNKNOWN/unavailable) when the bucket has
 *   NO known cost, or when the sum of its known costs overflows (e.g.
 *   costs whose finite sum exceeds Number.MAX_VALUE, which JSON would
 *   silently serialize as null); the structured counts still describe the
 *   records.
 * - `total` is a number (including 0 for a reported zero cost) when at
 *   least one valid cost is known and the sum is finite.
 * - Availability is ORDER-INDEPENDENT: each currency's known costs are
 *   summed in a canonical ASCENDING order (the multiset is sorted first),
 *   so the same set of costs always yields the same total decision no
 *   matter how the records arrived. Ascending order is also the standard
 *   choice that minimizes rounding loss.
 */

/** The usage statuses recorded by the provider usage layer (F3). */
export type UsageStatus = 'reported' | 'missing' | 'invalid-cost' | 'invalid-currency';

/**
 * The minimal cost record the aggregator consumes (the projection layer
 * maps a persisted usage record onto it).
 */
export interface CostRecord {
  /** The usage recording status (`reported|missing|invalid-cost|invalid-currency`). */
  status: UsageStatus;
  /** The recorded cost, or null when unknown. */
  cost: number | null;
  /** The recorded currency code, or null when unknown. */
  currency: string | null;
}

/** The per-currency aggregation for one currency. */
export interface CurrencyCostTotals {
  /** The ISO-4217-style currency code. */
  currency: string;
  /**
   * Sum of KNOWN costs in this currency (unknowns never contribute), or
   * `null` — an explicit UNKNOWN/unavailable — when no known cost exists
   * for this currency or the finite sum overflows. Never a numeric zero
   * standing in for an absent aggregate; a reported zero cost IS a
   * numeric 0.
   */
  total: number | null;
  /** Records with a known cost in this currency. */
  knownCount: number;
  /** Records attributed to this currency whose cost is UNKNOWN. */
  unknownCount: number;
}

/** The full cost aggregation for a scope. */
export interface CostAggregation {
  /** Per-currency totals, sorted by currency code (deterministic). */
  currencies: CurrencyCostTotals[];
  /** Records with a known, attributable cost. */
  knownCount: number;
  /** Records whose cost is unknown (missing usage / invalid cost / invalid currency). */
  unknownCount: number;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** True when the currency is an ISO-4217-style three-letter code. */
export function isValidCurrency(currency: string | null): currency is string {
  return currency !== null && CURRENCY_PATTERN.test(currency);
}

/** True when the cost is a finite, non-negative number. */
export function isValidCost(cost: number | null): cost is number {
  return cost !== null && Number.isFinite(cost) && cost >= 0;
}

/**
 * True when the record carries a cost that is KNOWN: status `reported`,
 * a valid finite non-negative cost and a valid currency code. Values are
 * re-validated even when the status claims `reported` (never trust a
 * recorded number without checking it).
 */
export function isKnownCostRecord(record: CostRecord): boolean {
  return (
    record.status === 'reported' && isValidCost(record.cost) && isValidCurrency(record.currency)
  );
}

/** Narrowed known-record shape for the aggregator's hot path. */
interface KnownCostRecord {
  cost: number;
  currency: string;
}

function asKnownCost(record: CostRecord): KnownCostRecord | null {
  if (
    record.status === 'reported' &&
    isValidCost(record.cost) &&
    isValidCurrency(record.currency)
  ) {
    return { cost: record.cost, currency: record.currency };
  }
  return null;
}

/**
 * Aggregate cost records BY CURRENCY with known/unknown counts. Currency
 * buckets are sorted by code so the output is deterministic; unknown
 * records are counted, never presented as zero.
 */
export function aggregateCosts(records: readonly CostRecord[]): CostAggregation {
  const buckets = new Map<string, CurrencyCostTotals>();
  let knownCount = 0;
  let unknownCount = 0;
  // Phase 1 — classify every record. Known costs are COLLECTED per
  // currency (not summed inline): the total decision must depend only on
  // the cost multiset, never on the arrival order (a sequential sum can
  // round small addends away after a large one, or overflow on a
  // different permutation of the same costs).
  const knownCosts = new Map<string, number[]>();
  const bucketFor = (currency: string): CurrencyCostTotals => {
    let bucket = buckets.get(currency);
    if (bucket === undefined) {
      bucket = { currency, total: null, knownCount: 0, unknownCount: 0 };
      buckets.set(currency, bucket);
    }
    return bucket;
  };
  for (const record of records) {
    const known = asKnownCost(record);
    if (known !== null) {
      knownCount += 1;
      bucketFor(known.currency).knownCount += 1;
      const costs = knownCosts.get(known.currency);
      if (costs === undefined) {
        knownCosts.set(known.currency, [known.cost]);
      } else {
        costs.push(known.cost);
      }
      continue;
    }
    unknownCount += 1;
    // A COST-side unknown (invalid-cost status, or a reported record whose
    // cost failed re-validation) with a valid currency attributes the
    // unknown to that currency's bucket. A currency-side unknown (missing
    // usage, invalid-currency status, malformed code) is global-only even
    // when it retains a syntactically valid code — the recorded status is
    // the authority on what failed.
    const costSideUnknown =
      record.status === 'invalid-cost' ||
      (record.status === 'reported' && !isValidCost(record.cost));
    if (costSideUnknown && isValidCurrency(record.currency)) {
      bucketFor(record.currency).unknownCount += 1;
    }
  }
  // Phase 2 — sum each currency's known costs in canonical ASCENDING
  // order (order-independent, rounding-minimal). An overflowing sum is an
  // explicit unavailable total (null, JSON-serializable), never Infinity
  // and never a numeric zero standing in for an absent aggregate.
  for (const [currency, costs] of knownCosts) {
    const bucket = bucketFor(currency); // always exists: known costs created it
    const sorted = [...costs].sort((a, b) => a - b);
    let sum = 0;
    for (const cost of sorted) {
      sum += cost;
      if (!Number.isFinite(sum)) {
        sum = Number.NaN; // overflow: stop early, mark unavailable
        break;
      }
    }
    bucket.total = Number.isFinite(sum) ? sum : null;
  }
  // Buckets are keyed by unique currency codes, so the comparator never
  // sees equal keys; the sort is deterministic for the same multiset.
  const currencies = [...buckets.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
  return { currencies, knownCount, unknownCount };
}
