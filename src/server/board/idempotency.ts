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
import {
  idempotencyConflictError,
  idempotencyInProgressError,
  invalidIdempotencyKeyError,
} from './errors.js';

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
  /**
   * Client-supplied idempotency key (non-empty, bounded). Missing
   * (undefined) keys are refused by the same validation as empty ones
   * (typed 400) — routes pass the header value through unchanged.
   */
  key: string | undefined;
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

/** The async ledger row additionally reads created_at (staleness reaping). */
interface AsyncLedgerRow {
  resourceType: string;
  intentHash: string;
  result: string;
  createdAt: string;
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

/**
 * Sentinel for a claimed-but-unfinished async mutation. It can never
 * collide with a stored result: results are JSON documents (always
 * starting with '{' or '['), the sentinel is a bare word.
 */
const PENDING_SENTINEL = '__idempotency_pending__';

/**
 * A pending claim older than this is STALE — its applier crashed before
 * finalizing the result (phase 2/3 never ran) and can no longer be
 * running (F3 review P2, gap 7). The window comfortably exceeds the
 * provider call timeout (PROVIDER_CALL_TIMEOUT_MS = 30s bounds the plan
 * flow's apply), so a LIVE applier can never reach it; only a dead one
 * can. Reaping stale claims lets a retry recover instead of hanging
 * "in progress" forever after a crash.
 */
export const STALE_CLAIM_MS = 120_000;

export interface RunIdempotentAsyncInput<T> {
  /**
   * Client-supplied idempotency key (non-empty, bounded). Missing
   * (undefined) keys are refused by the same validation as empty ones
   * (typed 400).
   */
  key: string | undefined;
  /** What resource kind this mutation targets (ledger metadata). */
  resourceType: string;
  /** The mutation intent — canonicalized + hashed to bind the key. */
  intent: unknown;
  /**
   * The mutation. May await I/O (e.g. a provider role call) and
   * therefore CANNOT run inside the writer transaction. It is invoked
   * AT MOST ONCE per key:
   * - Phase 1 (transaction): claim the key with a pending placeholder
   *   (the writer lock serializes claims — exactly one caller claims);
   *   an existing completed row replays the original result, a pending
   *   row is in progress (typed 409), an intent mismatch is a typed 409.
   * - Phase 2: `apply` runs OUTSIDE the transaction; on failure the
   *   claim is released (a failed attempt never applied — a retry may
   *   apply).
   * - Phase 3 (transaction): the placeholder becomes the stored result.
   */
  apply: () => Promise<T>;
}

/**
 * Async-capable variant of `runIdempotent` for mutations whose apply
 * performs I/O between the ledger write and the result (the F3 plan
 * flow: a provider role call cannot run inside the SQLite writer
 * transaction). Same contract as the sync variant: identical intent +
 * key replays the original result; conflicting reuse or an in-flight
 * claim is a typed 409; a failed apply records nothing.
 */
export async function runIdempotentAsync<T>(
  app: AppDatabase,
  input: RunIdempotentAsyncInput<T>,
  deps: RunIdempotentDeps = {},
): Promise<IdempotencyOutcome<T>> {
  const key = input.key;
  if (typeof key !== 'string' || key.trim() === '' || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw invalidIdempotencyKeyError();
  }
  const hash = intentHash(input.intent);

  // Phase 1: claim the key (or replay / conflict / in-progress).
  const claim = withWriteTransaction(app, () => {
    const existing = app
      .statement<AsyncLedgerRow>(
        'SELECT intent_hash AS intentHash, resource_type AS resourceType, result, created_at AS createdAt FROM idempotency_keys WHERE key = ?',
      )
      .get(key);
    if (existing !== undefined) {
      if (existing.intentHash !== hash || existing.resourceType !== input.resourceType) {
        throw idempotencyConflictError();
      }
      if (existing.result !== PENDING_SENTINEL) {
        // A completed row replays the original result.
        return { claimed: false as const, result: JSON.parse(existing.result) as T };
      }
      // A pending row is in progress — UNLESS it is STALE: a claim whose
      // applier crashed before finalizing the result can no longer be
      // applied by anyone. Older than the staleness window (which
      // comfortably exceeds the provider call timeout, so a live applier
      // can never reach it), reap the dead claim so the retry re-claims
      // and applies instead of hanging "in progress" forever (F3 review
      // P2, gap 7).
      const now = deps.now?.() ?? new Date();
      const ageMs = now.getTime() - Date.parse(existing.createdAt);
      if (ageMs < STALE_CLAIM_MS) {
        throw idempotencyInProgressError();
      }
      app
        .statement(
          'DELETE FROM idempotency_keys WHERE key = ? AND result = ? AND intent_hash = ? AND resource_type = ?',
        )
        .run(key, PENDING_SENTINEL, hash, input.resourceType);
      // fall through: claim fresh below
    }
    app
      .statement(
        `INSERT INTO idempotency_keys (key, intent_hash, resource_type, result, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        hash,
        input.resourceType,
        PENDING_SENTINEL,
        (deps.now?.() ?? new Date()).toISOString(),
      );
    return { claimed: true as const };
  });
  if (!claim.claimed) {
    return { result: claim.result, duplicate: true };
  }

  // Phase 2: apply OUTSIDE the transaction (I/O allowed).
  let result: T;
  try {
    result = await input.apply();
  } catch (error) {
    // A failed attempt never applied: release the claim so a retry with
    // the same key + intent may apply.
    withWriteTransaction(app, () => {
      app
        .statement(
          'DELETE FROM idempotency_keys WHERE key = ? AND result = ? AND intent_hash = ? AND resource_type = ?',
        )
        .run(key, PENDING_SENTINEL, hash, input.resourceType);
    });
    throw error;
  }

  // Phase 3: the placeholder becomes the stored result.
  withWriteTransaction(app, () => {
    app
      .statement(
        'UPDATE idempotency_keys SET result = ? WHERE key = ? AND result = ? AND intent_hash = ? AND resource_type = ?',
      )
      .run(JSON.stringify(result), key, PENDING_SENTINEL, hash, input.resourceType);
  });
  return { result, duplicate: false };
}
