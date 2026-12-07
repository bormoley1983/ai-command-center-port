/**
 * Durable idempotency ledger (F2 — the K4 pattern from the F0 spike,
 * productionized; this is the "idempotent mutations migration" moved from
 * F1 to F2 per the F1 review).
 *
 * Technical specification (routes): "Mutations carry an idempotency key
 * and an expected revision. A duplicate key with identical intent returns
 * the original result, and conflicting reuse or stale approval returns a
 * typed 409."
 *
 * Contract:
 * - `runIdempotent` executes `apply` AT MOST ONCE per key: the ledger row
 *   and the mutation's state + events are written in ONE transaction
 *   (BEGIN IMMEDIATE — the SQLite writer lock serializes concurrent
 *   retries of the same key, so exactly one applies).
 * - Duplicate key + identical intent -> the ORIGINAL result is returned
 *   (`duplicate: true`); the mutation does not run again.
 * - Duplicate key + different intent -> typed 409
 *   (idempotencyConflictError): the key is bound to one intent.
 * - If `apply` throws, nothing is recorded: the retry with the same key
 *   applies the mutation (a failed attempt never applied, so exactly-once
 *   still holds).
 *
 * Intent binding uses a canonicalized hash: object keys are sorted
 * recursively (arrays keep their order), so two requests carrying the
 * same data in different key order share one intent — and different data
 * under one key is refused.
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { idempotencyConflictError, invalidIdempotencyKeyError } from './errors.js';

/** Idempotency keys are bounded (the spike schema used 128; keep it). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/**
 * Canonical JSON: object keys sorted recursively, arrays order-sensitive.
 * Two intents that carry the same data hash equal regardless of the key
 * order the client serialized them in.
 */
export function canonicalizeIntent(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeIntent(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalizeIntent(record[key])}`);
  return `{${parts.join(',')}}`;
}

/** Stable SHA-256 of the canonicalized intent (hex). */
export function intentHash(intent: unknown): string {
  return createHash('sha256').update(canonicalizeIntent(intent)).digest('hex');
}

export interface RunIdempotentInput<T> {
  /** Client-supplied idempotency key (bounded, non-empty). */
  key: string;
  /** What resource kind this mutation targets (ledger metadata). */
  resourceType: string;
  /** The mutation intent — canonicalized + hashed to bind the key. */
  intent: unknown;
  /**
   * The mutation itself: writes state AND events on the same connection.
   * Called inside the ledger transaction; its return value is serialized
   * into the ledger as the original result.
   */
  apply: () => T;
}

export interface IdempotencyOutcome<T> {
  result: T;
  /** True when the key was already recorded (the original result replayed). */
  duplicate: boolean;
}

interface LedgerRow {
  intentHash: string;
  result: string;
}

export interface RunIdempotentDeps {
  /** Injectable clock for the ledger's created_at (tests control time). */
  now?: () => Date;
}

/**
 * Execute `apply` at most once per key. Throws BoardError (400 bad key /
 * 409 conflicting intent) or whatever `apply` throws (after rolling back —
 * no ledger entry survives a failed apply).
 */
export function runIdempotent<T>(
  app: AppDatabase,
  input: RunIdempotentInput<T>,
  deps: RunIdempotentDeps = {},
): IdempotencyOutcome<T> {
  const key = input.key;
  if (typeof key !== 'string' || key.trim() === '' || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw invalidIdempotencyKeyError();
  }
  const hash = intentHash(input.intent);

  // The ledger row and the mutation's state + events share ONE write
  // transaction (withWriteTransaction nests with the store's own
  // transaction — the outermost call owns BEGIN/COMMIT/ROLLBACK), so a
  // crash can never leave state without its ledger entry or vice versa.
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<LedgerRow>(
        'SELECT intent_hash AS intentHash, result FROM idempotency_keys WHERE key = ?',
      )
      .get(key);

    if (existing !== undefined) {
      if (existing.intentHash !== hash) {
        // Same key, different intent: refuse rather than mix operations
        // under one key (K4 contract).
        throw idempotencyConflictError();
      }
      // Same key, same intent: return the ORIGINAL result; the mutation
      // does not run again no matter how often the retry repeats.
      return {
        result: JSON.parse(existing.result) as T,
        duplicate: true,
      };
    }

    const result = input.apply();
    app
      .statement(
        `INSERT INTO idempotency_keys (key, intent_hash, resource_type, result, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        hash,
        input.resourceType,
        JSON.stringify(result),
        (deps.now?.() ?? new Date()).toISOString(),
      );
    return { result, duplicate: false };
  });
}
