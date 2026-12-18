/**
 * Write-transaction helper with nesting support.
 *
 * SQLite has no nested transactions, and F2's mutation layers nest: the
 * idempotency ledger wraps a store mutation, and every store mutation
 * wraps its state write + event append ("Write state and events
 * together"). The OUTERMOST `withWriteTransaction` call owns
 * BEGIN IMMEDIATE / COMMIT / ROLLBACK; inner calls run inside the outer
 * transaction without touching transaction state.
 *
 * Depth is tracked per connection (WeakMap keyed by the AppDatabase
 * instance). All store operations are synchronous (node:sqlite is
 * synchronous), so the depth counter cannot interleave within one call.
 *
 * Failure semantics: a throw anywhere rolls back the WHOLE unit (the
 * outermost handler), so a failed inner mutation can never leave partial
 * state — and a failed idempotent apply leaves no ledger entry, which is
 * exactly the K4 retry contract (a failed attempt never applied, so the
 * retry with the same key applies it once).
 */
import type { AppDatabase } from './database.js';

const depths = new WeakMap<AppDatabase, number>();

/**
 * F5-6 slice 3: the post-commit lifecycle-event mechanism.
 *
 * `appendEvent` runs INSIDE the mutation's write transaction, so a projection
 * sync scheduled there could publish ROLLED-BACK state. These helpers let a
 * producer queue the events it appended; the OUTERMOST `withWriteTransaction`
 * drains the queue only AFTER a successful COMMIT (never after a ROLLBACK),
 * invoking the registered handlers with each handler's failure isolated from
 * the mutation result and from the other handlers.
 */
export interface CommittedLifecycleEvent {
  type: string;
  runId?: number | null;
  payload?: unknown;
}

type EventsCommittedHandler = (app: AppDatabase, events: CommittedLifecycleEvent[]) => void;

const pendingEvents = new WeakMap<AppDatabase, CommittedLifecycleEvent[]>();
const commitHandlers: EventsCommittedHandler[] = [];

/** Queue an appended event for post-commit dispatch (called by appendEvent). */
export function queueEventForPostCommit(app: AppDatabase, event: CommittedLifecycleEvent): void {
  const list = pendingEvents.get(app);
  if (list === undefined) {
    return; // not inside a tracked transaction — nothing to defer to
  }
  list.push(event);
}

/**
 * Register a post-commit handler (invoked after the OUTERMEST transaction
 * commits, with the events appended during it). Idempotent per handler
 * reference. A handler's throw is isolated (never breaks the mutation or the
 * other handlers).
 */
export function onEventsCommitted(handler: EventsCommittedHandler): void {
  if (!commitHandlers.includes(handler)) {
    commitHandlers.push(handler);
  }
}

/** Drain + dispatch the queued events after a successful COMMIT (isolated). */
function dispatchCommittedEvents(app: AppDatabase): void {
  const list = pendingEvents.get(app) ?? [];
  pendingEvents.delete(app);
  if (list.length === 0) {
    return;
  }
  for (const handler of commitHandlers) {
    try {
      handler(app, list);
    } catch {
      // A bookkeeping handler failure is isolated from the committed mutation.
    }
  }
}

export function withWriteTransaction<T>(app: AppDatabase, fn: () => T): T {
  const depth = depths.get(app) ?? 0;
  if (depth > 0) {
    depths.set(app, depth + 1);
    try {
      return fn();
    } finally {
      depths.set(app, depth);
    }
  }

  depths.set(app, 1);
  // F5-6 slice 3: begin collecting lifecycle events for post-commit dispatch.
  pendingEvents.set(app, []);
  // NOTE: deliberately NO `finally` here — v8/istanbul cannot count the
  // implicit catch->finally transition branch of a try/catch/finally
  // (it stays at 0 hits and fails the per-module branch gate even though
  // every path runs the reset). The depth reset is therefore explicit on
  // both completion paths; `depths.set` on a WeakMap cannot throw.
  try {
    // BEGIN lives INSIDE the try: a failed mode switch / lock timeout
    // must still reset the depth, or the NEXT call would believe it is
    // nested and run without any transaction.
    app.db.exec('BEGIN IMMEDIATE');
    const result = fn();
    app.db.exec('COMMIT');
    depths.set(app, 0);
    // F5-6 slice 3: dispatch the committed lifecycle events AFTER the commit
    // (never after a rollback); each handler's failure is isolated from the
    // mutation result and from the other handlers.
    dispatchCommittedEvents(app);
    return result;
  } catch (err) {
    try {
      app.db.exec('ROLLBACK');
    } catch {
      // The transaction may already be aborted (constraint violation), or
      // BEGIN itself failed before a transaction existed; rolling back a
      // non-transaction is a no-op (F0 migration-runner pattern).
    }
    depths.set(app, 0);
    // F5-6 slice 3: a rollback DISCARDS the queued events — rolled-back
    // state is never published to the projection.
    pendingEvents.delete(app);
    throw err;
  }
}

/**
 * READ-transaction helper (F5-4 slice 7 review round 1, P2: the metrics
 * adapter's three reads shared no snapshot — a concurrent commit between
 * the runs and events SELECTs could mix stale runs with later events
 * (and a missing run's events used to throw on the orphan guard).
 *
 * The whole read unit runs inside ONE deferred transaction: in WAL mode
 * every SELECT then sees the SAME consistent snapshot, so a multi-query
 * reader can never mix evidence from two commits. Reads never take the
 * write lock (BEGIN, not BEGIN IMMEDIATE); nesting follows the same
 * depth rule as `withWriteTransaction` (a read inside an open write
 * transaction simply joins it).
 */
export function withReadTransaction<T>(app: AppDatabase, fn: () => T): T {
  const depth = depths.get(app) ?? 0;
  if (depth > 0) {
    depths.set(app, depth + 1);
    try {
      return fn();
    } finally {
      depths.set(app, depth);
    }
  }
  depths.set(app, 1);
  try {
    app.db.exec('BEGIN');
    const result = fn();
    app.db.exec('COMMIT');
    depths.set(app, 0);
    return result;
  } catch (err) {
    try {
      app.db.exec('ROLLBACK');
    } catch {
      // The transaction may already be aborted, or BEGIN itself failed
      // before a transaction existed (a no-op rollback, F0 pattern).
    }
    depths.set(app, 0);
    throw err;
  }
}
