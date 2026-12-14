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
 * - Unknown records with a VALID currency attribute the unknown count to
 *   that currency's bucket (the cost is unknown, the currency is not).
 * - Unknown records with no usable currency (missing usage,
 *   invalid-currency status, malformed code) are global-unknown only —
 *   an unattributable cost is never folded into another currency's total.
 * - Unknown counts are NEVER added to a currency total: a total is the
 *   sum of known costs only, and `unknownCount` says how many records
 *   could not contribute.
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
  /** Sum of KNOWN costs in this currency (unknowns never contribute). */
  total: number;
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
  for (const record of records) {
    const known = asKnownCost(record);
    if (known !== null) {
      knownCount += 1;
      const bucket = buckets.get(known.currency) ?? {
        currency: known.currency,
        total: 0,
        knownCount: 0,
        unknownCount: 0,
      };
      bucket.total += known.cost;
      bucket.knownCount += 1;
      buckets.set(known.currency, bucket);
      continue;
    }
    unknownCount += 1;
    // An unknown cost with a VALID currency still attributes its unknown
    // to that currency's bucket; an unattributable one stays global.
    if (isValidCurrency(record.currency)) {
      const bucket = buckets.get(record.currency) ?? {
        currency: record.currency,
        total: 0,
        knownCount: 0,
        unknownCount: 0,
      };
      bucket.unknownCount += 1;
      buckets.set(record.currency, bucket);
    }
  }
  const currencies = [...buckets.values()].sort((a, b) =>
    a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0,
  );
  return { currencies, knownCount, unknownCount };
}
