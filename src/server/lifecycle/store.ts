import { TERMINAL_RUN_STATES } from '../runs/lifecycle.js';
import { withWriteTransaction } from '../db/transaction.js';
import type { AppDatabase } from '../db/database.js';

export interface ActiveWork {
  activeRuns: number;
  activeLeases: number;
  openReleases: number;
  pendingCommandDecisions: number;
  openQuestions: number;
  activeSessions: number;
  drafts: number;
}

export interface DrainRequest {
  id: number;
  requestedBy: string;
  reason: string;
  status: 'draining' | 'uncertain' | 'reconciled' | 'confirmed' | 'released';
  proofDeadline: string;
  activeWork: ActiveWork;
  recoveryInstructions: string;
  createdAt: string;
  resolvedAt: string | null;
}

export const DRAIN_PROOF_MS = 30_000;

const RECOVERY =
  'Shutdown could not be proven within the time limit. Do not launch a replacement service yet: ' +
  'check for the existing host process, reconcile active work from the board, then confirm shutdown ' +
  'or retry the drain. Uncertain work is shown at the top of Attention.';

function count(db: AppDatabase, sql: string): number {
  const row = db.prepare(sql).get() as { n?: number } | undefined;
  return row?.n ?? 0;
}

export function collectActiveWork(db: AppDatabase): ActiveWork {
  const terminal = TERMINAL_RUN_STATES.map((s) => `'${s}'`).join(',');
  return {
    activeRuns: count(db, `SELECT COUNT(*) AS n FROM runs WHERE state NOT IN (${terminal})`),
    activeLeases: count(
      db,
      "SELECT COUNT(*) AS n FROM worker_step_reservations WHERE state = 'reserved'",
    ),
    openReleases: count(
      db,
      "SELECT COUNT(*) AS n FROM execution_releases WHERE state IN ('held','pending')",
    ),
    pendingCommandDecisions: count(
      db,
      "SELECT COUNT(*) AS n FROM command_approvals WHERE status = 'pending'",
    ),
    openQuestions: count(db, 'SELECT COUNT(*) AS n FROM run_questions WHERE answered_at IS NULL'),
    activeSessions: count(
      db,
      "SELECT COUNT(*) AS n FROM sessions WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ),
    drafts: count(db, 'SELECT COUNT(*) AS n FROM conversation_drafts'),
  };
}

/** New claims stay blocked through reconciliation until shutdown is
 *  confirmed: a reconciled drain has proved quiescence once, but new
 *  work may start between reconcile and confirm, so the gate only
 *  opens when proof of shutdown is recorded. */
export function isDraining(db: AppDatabase): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS x FROM host_drain_requests WHERE status IN ('draining','uncertain','reconciled','confirmed') LIMIT 1",
    )
    .get();
  return row !== undefined;
}

export function assertClaimsAllowed(db: AppDatabase): void {
  if (isDraining(db)) {
    const err = new Error(
      'Host drain in progress: new claims are stopped until shutdown is confirmed.',
    );
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }
}

export function createDrainRequest(
  db: AppDatabase,
  input: { requestedBy: string; reason: string; now?: Date },
): DrainRequest {
  const now = input.now ?? new Date();
  const deadline = new Date(now.getTime() + DRAIN_PROOF_MS).toISOString();
  const activeWork = collectActiveWork(db);
  const info = db
    .prepare(
      `INSERT INTO host_drain_requests (requested_by, reason, status, proof_deadline, active_work_json, recovery_instructions, created_at)
       VALUES (?, ?, 'draining', ?, ?, ?, ?)`,
    )
    .run(
      input.requestedBy,
      input.reason,
      deadline,
      JSON.stringify(activeWork),
      RECOVERY,
      now.toISOString(),
    );
  return getDrainRequest(db, Number(info.lastInsertRowid))!;
}

export function getDrainRequest(db: AppDatabase, id: number): DrainRequest | null {
  const r = db.prepare('SELECT * FROM host_drain_requests WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  if (!r) {
    return null;
  }
  return {
    id: r.id as number,
    requestedBy: r.requested_by as string,
    reason: r.reason as string,
    status: r.status as DrainRequest['status'],
    proofDeadline: r.proof_deadline as string,
    activeWork: JSON.parse(r.active_work_json as string) as ActiveWork,
    recoveryInstructions: r.recovery_instructions as string,
    createdAt: r.created_at as string,
    resolvedAt: (r.resolved_at as string | null) ?? null,
  };
}

/** Expire a draining request whose proof deadline passed into `uncertain`
 *  (visible, with recovery instructions) instead of silently succeeding. */
export function refreshDrainProof(
  db: AppDatabase,
  id: number,
  now = new Date(),
): DrainRequest | null {
  const drain = getDrainRequest(db, id);
  if (
    (drain?.status === 'draining' || drain?.status === 'reconciled') &&
    now.toISOString() > drain.proofDeadline
  ) {
    // A reconciled drain that never receives shutdown proof also expires
    // into the visible uncertain state instead of silently succeeding.
    db.prepare(
      "UPDATE host_drain_requests SET status='uncertain' WHERE id=? AND status IN ('draining','reconciled')",
    ).run(id);
    return getDrainRequest(db, id);
  }
  return drain;
}

function drainBlockedError(message: string): Error {
  const err = new Error(message);
  (err as Error & { statusCode?: number }).statusCode = 409;
  return err;
}

/** Reconcile only against actual current work: active runs or live
 *  leases block reconciliation so the claim gate stays closed while
 *  ownership is unresolved. */
export function reconcileDrain(db: AppDatabase, id: number, now = new Date()): DrainRequest | null {
  const drain = refreshDrainProof(db, id, now);
  if (!drain || drain.status === 'confirmed') {
    return drain;
  }
  const work = collectActiveWork(db);
  if (work.activeRuns > 0 || work.activeLeases > 0) {
    throw drainBlockedError(
      `Cannot reconcile drain ${String(id)}: ${String(work.activeRuns)} active runs and ${String(work.activeLeases)} live leases remain.`,
    );
  }
  db.prepare("UPDATE host_drain_requests SET status='reconciled', resolved_at=? WHERE id=?").run(
    now.toISOString(),
    id,
  );
  return getDrainRequest(db, id);
}

/** Shutdown may only be confirmed after a successful reconciliation;
 *  confirming directly (or from uncertain) never releases the gate. */
export function confirmShutdown(
  db: AppDatabase,
  id: number,
  now = new Date(),
): DrainRequest | null {
  const drain = refreshDrainProof(db, id, now);
  if (!drain || drain.status === 'confirmed') {
    return drain;
  }
  if (drain.status !== 'reconciled') {
    throw drainBlockedError(
      `Cannot confirm shutdown for drain ${String(id)} in status '${drain.status}': reconcile active work first.`,
    );
  }
  // Re-check ownership atomically with the confirmation inside one
  // write transaction: work that started between reconcile and confirm
  // blocks it, and no claim can interleave between check and update.
  // The claim gate stays closed through 'confirmed' (isDraining) until
  // the operator releases it explicitly after a safe restart.
  return withWriteTransaction(db, () => {
    const work = collectActiveWork(db);
    if (work.activeRuns > 0 || work.activeLeases > 0) {
      throw drainBlockedError(
        `Cannot confirm shutdown for drain ${String(id)}: ${String(work.activeRuns)} active runs and ${String(work.activeLeases)} live leases remain.`,
      );
    }
    db.prepare("UPDATE host_drain_requests SET status='confirmed', resolved_at=? WHERE id=?").run(
      now.toISOString(),
      id,
    );
    return getDrainRequest(db, id);
  });
}

/** Release the claim gate after a confirmed shutdown and safe restart.
 *  Only a 'confirmed' drain can be released, and only when no active
 *  runs or live leases have appeared since confirmation. */
export function releaseDrainGate(
  db: AppDatabase,
  id: number,
  now = new Date(),
): DrainRequest | null {
  const drain = getDrainRequest(db, id);
  if (!drain || drain.status === 'released') {
    return drain;
  }
  if (drain.status !== 'confirmed') {
    throw drainBlockedError(
      `Cannot release drain ${String(id)} in status '${drain.status}': only a confirmed shutdown releases the gate.`,
    );
  }
  return withWriteTransaction(db, () => {
    const work = collectActiveWork(db);
    if (work.activeRuns > 0 || work.activeLeases > 0) {
      throw drainBlockedError(
        `Cannot release drain ${String(id)}: ${String(work.activeRuns)} active runs and ${String(work.activeLeases)} live leases remain.`,
      );
    }
    db.prepare("UPDATE host_drain_requests SET status='released', resolved_at=? WHERE id=?").run(
      now.toISOString(),
      id,
    );
    return getDrainRequest(db, id);
  });
}

/** The newest unresolved drain, with proof expiry refreshed/persisted. */
export function refreshLatestDrain(db: AppDatabase, now = new Date()): DrainRequest | null {
  const row = db
    .prepare(
      "SELECT id FROM host_drain_requests WHERE status IN ('draining','uncertain','reconciled','confirmed') ORDER BY id DESC LIMIT 1",
    )
    .get() as { id?: number } | undefined;
  if (row?.id === undefined) {
    return null;
  }
  return refreshDrainProof(db, row.id, now);
}

export function recordViewerDetach(db: AppDatabase, username: string, now = new Date()): void {
  db.prepare('INSERT INTO host_viewer_detaches (username, created_at) VALUES (?, ?)').run(
    username,
    now.toISOString(),
  );
}

export function saveLastSafeScreen(
  db: AppDatabase,
  username: string,
  screen: string,
  now = new Date(),
): void {
  db.prepare(
    `INSERT INTO host_last_safe_screen (username, screen, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET screen=excluded.screen, updated_at=excluded.updated_at`,
  ).run(username, screen, now.toISOString());
}

export function getLastSafeScreen(db: AppDatabase, username: string): string | null {
  const r = db
    .prepare('SELECT screen FROM host_last_safe_screen WHERE username = ?')
    .get(username) as { screen?: string } | undefined;
  return r?.screen ?? null;
}
