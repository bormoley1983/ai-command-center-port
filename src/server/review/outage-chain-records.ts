/**
 * Outage chain records (F5-3 slice-3 review round 2, finding G1): the
 * durable stage-2 completion tracking, keyed by the INITIAL failed
 * invocation.
 *
 * Stage 2 (the initial dispatch's outage chaining —
 * `completeOutageChainFromOutcome`) may legitimately complete in several
 * ways: it creates the first schedule ('scheduled'), it applies the
 * actionable pause ('paused'), or it deliberately does NOT chain because
 * the outcome is already handled or superseded ('superseded' — another
 * chain owns the run, the run left the review, or the bound candidate
 * changed). Without a durable record, a same-key replay of a stored
 * retryable outcome could start an already-handled outage again (a new
 * attempt 2 for the same invocation — immediately due, because the
 * retained terminalAt anchors the window at the first failure), or revive
 * a failure that was suppressed while another chain owned the run once
 * that chain has ended.
 *
 * The record is written atomically with its outcome: the 'scheduled' /
 * 'paused' records commit inside the SAME transaction as the schedule /
 * pause; the 'superseded' record IS the recording of the supersession.
 *
 * This module is STORAGE-ONLY (the decision logic lives in
 * `retry-dispatch.ts`).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';

/** The stage-2 dispositions (G1). */
export type OutageChainDisposition = 'scheduled' | 'paused' | 'superseded';

export interface OutageChainRecord {
  invocationId: string;
  runId: number;
  disposition: OutageChainDisposition;
  detail: string | null;
  createdAt: string;
}

export interface RecordOutageChainInput {
  invocationId: string;
  runId: number;
  disposition: OutageChainDisposition;
  detail?: string;
}

export interface OutageChainRecordDeps {
  /** Who performs the record (recorded on the event). */
  actor: string;
  /** Injectable clock (tests). */
  now?: () => Date;
}

/** The stage-2 record for an invocation (undefined when never recorded). */
export function getOutageChainRecord(
  app: AppDatabase,
  invocationId: string,
): OutageChainRecord | undefined {
  const row = app
    .statement<{
      invocationId: string;
      runId: number;
      disposition: string;
      detail: string | null;
      createdAt: string;
    }>(
      `SELECT invocation_id AS invocationId, run_id AS runId, disposition,
              detail, created_at AS createdAt
         FROM reviewer_outage_chain_records WHERE invocation_id = ?`,
    )
    .get(invocationId);
  if (row === undefined) {
    return undefined;
  }
  return {
    invocationId: row.invocationId,
    runId: row.runId,
    disposition: row.disposition as OutageChainDisposition,
    detail: row.detail,
    createdAt: row.createdAt,
  };
}

/**
 * Record the stage-2 disposition (+ the auditable event). When the caller
 * is already inside a write transaction (the chain's settle/pause unit),
 * the record commits atomically with it (withWriteTransaction nests — the
 * outermost call owns BEGIN/COMMIT/ROLLBACK).
 */
export function recordOutageChainDisposition(
  app: AppDatabase,
  input: RecordOutageChainInput,
  deps: OutageChainRecordDeps,
): OutageChainRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO reviewer_outage_chain_records
           (invocation_id, run_id, disposition, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.invocationId, input.runId, input.disposition, input.detail ?? null, now);
    appendEvent(
      app,
      {
        type: 'reviewer.outage.chain.recorded',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          runId: input.runId,
          invocationId: input.invocationId,
          disposition: input.disposition,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return {
      invocationId: input.invocationId,
      runId: input.runId,
      disposition: input.disposition,
      detail: input.detail ?? null,
      createdAt: now,
    };
  });
}
