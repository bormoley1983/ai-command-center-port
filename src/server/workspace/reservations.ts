/**
 * Project reservations + named verification resources (F4.1).
 *
 * Technical specification ("Workspace and command policy"): "Reserve
 * the project for each executing or unresolved write attempt and hold
 * named verification resources while needed. Persist ownership, release
 * on terminal state and reconcile stale owners at startup. Disallow
 * overlapping roots as a second path to the same original."
 *
 * Contract:
 * - ONE held reservation per project: writes serialize per project
 *   (decision 0002 — "serialize writes per project"). A second run
 *   attempting to reserve the same project gets a typed 409; the SAME
 *   run re-acquiring is idempotent (retries preserve prior outcomes).
 * - `root_path` records the canonical project root at acquire time —
 *   ownership evidence (the F2 canonical identity).
 * - Verification resources (the plan's named shared checkResources) are
 *   NESTED under a reservation (M1 team contract: "The team holds the
 *   M0 project-wide write reservation. Child file and shared-resource
 *   reservations are nested under it."). Releasing a reservation
 *   cascades to its held resources.
 * - `reconcileStaleReservations` is the STARTUP hook: held reservations
 *   whose OWNER PROCESS is provably dead become `stale` (together with
 *   their held resources) for reconciliation. F4 review #9: reservations
 *   record their owner (migration v9 `owner_pid`), so a SECOND server
 *   sharing the database never invalidates the first server's live
 *   holds — alive or unknown owners are left held. The associated RUN
 *   recovery (resume/pause decisions) is F6's — this module only
 *   reconciles the workspace ownership records.
 * - All writes run in a write transaction (state + consistency
 *   together, the store pattern from F2/F3).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getRun } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import {
  invalidReservationError,
  reservationConflictError,
  reservationNotFoundError,
  reservationOwnershipError,
  resourceConflictError,
} from './errors.js';

/** Reservation lifecycle (migration v7 `reservations.state`). */
export type ReservationState = 'held' | 'released' | 'stale';

export interface ReservationRecord {
  id: number;
  projectId: number;
  runId: number;
  /** Canonical project root at acquire time (ownership evidence). */
  rootPath: string;
  state: ReservationState;
  acquiredAt: string;
  releasedAt: string | null;
  releaseReason: string | null;
  /**
   * Owning process identity (migration v9 `owner_pid`) — the F4 review
   * #9 ownership evidence. Production records `process.pid`; startup
   * reconciliation uses it to tell an orphan (owner dead) from a live
   * hold (owner alive). NULL = unknown owner (left held, never
   * invalidated).
   */
  ownerPid: number | null;
}

export interface ResourceHoldRecord {
  id: number;
  name: string;
  projectId: number;
  reservationId: number;
  runId: number;
  state: ReservationState;
  acquiredAt: string;
  releasedAt: string | null;
}

export interface ReservationDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
  /**
   * Owning-process identity recorded on the reservation (default
   * `process.pid`). Tests inject a token to control the liveness
   * reconciliation sees (F4 review #9).
   */
  pid?: number;
  /**
   * Liveness predicate used by startup reconciliation (default: real
   * PID liveness). A held reservation is reconciled ONLY when its owner
   * is provably dead, so a second server never invalidates a live hold.
   */
  isProcessAlive?: (pid: number) => boolean;
}

interface ReservationRow {
  id: number;
  project_id: number;
  run_id: number;
  root_path: string;
  state: string;
  acquired_at: string;
  released_at: string | null;
  release_reason: string | null;
  owner_pid: number | null;
}

interface ResourceRow {
  id: number;
  name: string;
  project_id: number;
  reservation_id: number;
  run_id: number;
  state: string;
  acquired_at: string;
  released_at: string | null;
}

function toReservation(row: ReservationRow): ReservationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    rootPath: row.root_path,
    state: row.state as ReservationState,
    acquiredAt: row.acquired_at,
    releasedAt: row.released_at,
    releaseReason: row.release_reason,
    ownerPid: row.owner_pid,
  };
}

function toResource(row: ResourceRow): ResourceHoldRecord {
  return {
    id: row.id,
    name: row.name,
    projectId: row.project_id,
    reservationId: row.reservation_id,
    runId: row.run_id,
    state: row.state as ReservationState,
    acquiredAt: row.acquired_at,
    releasedAt: row.released_at,
  };
}

const RESERVATION_COLUMNS =
  'id, project_id, run_id, root_path, state, acquired_at, released_at, release_reason, owner_pid';
const RESOURCE_COLUMNS =
  'id, name, project_id, reservation_id, run_id, state, acquired_at, released_at';

/**
 * Acquire (or re-acquire) the project write reservation for a run.
 *
 * - The run must exist (typed 404) and belong to the project (400 on
 *   mismatch — the run carries its own project identity).
 * - A held reservation from ANOTHER run conflicts (typed 409 —
 *   "Disallow overlapping roots as a second path to the same
 *   original"); the same run re-acquiring returns the existing record
 *   (idempotent — retries preserve prior outcomes).
 */
export function acquireReservation(
  app: AppDatabase,
  input: { projectId: number; runId: number },
  deps: ReservationDeps = {},
): ReservationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const run = getRun(app, input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }
    if (run.projectId !== input.projectId) {
      throw invalidReservationError(
        `run ${String(input.runId)} belongs to project ${String(run.projectId)}, not ${String(input.projectId)}`,
      );
    }
    const project = app
      .statement<{ root_path: string }>('SELECT root_path FROM projects WHERE id = ?')
      .get(input.projectId);
    if (project === undefined) {
      throw invalidReservationError(`project ${String(input.projectId)} not found`);
    }

    // M1-4: a team execution attempt holds the project exclusively.
    // An independent M0 run must not enter while a team owns it.
    const teamHoldTable = app
      .statement<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_project_holds'",
      )
      .get();
    if (teamHoldTable !== undefined) {
      const teamHold = app
        .statement<{ team_id: number }>(
          "SELECT team_id FROM team_project_holds WHERE project_id = ? AND state = 'held' LIMIT 1",
        )
        .get(input.projectId);
      if (teamHold !== undefined) {
        throw reservationConflictError(input.runId, teamHold.team_id);
      }
    }

    const existing = app
      .statement<ReservationRow>(
        `SELECT ${RESERVATION_COLUMNS} FROM reservations
         WHERE project_id = ? AND state = 'held'`,
      )
      .get(input.projectId);
    if (existing !== undefined) {
      if (existing.run_id === input.runId) {
        // F4 review #8 (P2): idempotent re-acquisition is ONLY for the
        // SAME verified service instance (the recorded owner_pid). A
        // DIFFERENT live instance — or an unknown pre-v9 owner —
        // re-acquiring the same run's hold is an OWNERSHIP TRANSFER:
        // refuse it. The old behavior silently handed the hold to any
        // caller presenting the same run id, so a second service could
        // reuse a live reservation. The explicit reconciliation step
        // (reconcileReservationOwnership) is the only transfer path.
        const requesterPid = deps.pid ?? process.pid;
        if (existing.owner_pid === requesterPid) {
          return toReservation(existing);
        }
        throw reservationOwnershipError(existing.id, existing.owner_pid, requesterPid);
      }
      throw reservationConflictError(input.runId, existing.run_id);
    }

    const ownerPid = deps.pid ?? process.pid;
    const id = Number(
      app
        .statement(
          `INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at, owner_pid)
           VALUES (?, ?, ?, 'held', ?, ?)`,
        )
        .run(input.projectId, input.runId, project.root_path, now, ownerPid).lastInsertRowid,
    );
    return {
      id,
      projectId: input.projectId,
      runId: input.runId,
      rootPath: project.root_path,
      state: 'held',
      acquiredAt: now,
      releasedAt: null,
      releaseReason: null,
      ownerPid,
    };
  });
}

/** Load a reservation (typed 404 when missing). */
export function getReservation(app: AppDatabase, reservationId: number): ReservationRecord {
  const row = app
    .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
    .get(reservationId);
  if (row === undefined) {
    throw reservationNotFoundError(reservationId);
  }
  return toReservation(row);
}

/** List the HELD reservations (the live ownership view). */
export function listHeldReservations(app: AppDatabase): ReservationRecord[] {
  return app
    .statement<ReservationRow>(
      `SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE state = 'held' ORDER BY id`,
    )
    .all()
    .map(toReservation);
}

/**
 * Release a reservation ("release on terminal state"). Idempotent:
 * releasing an already-released/stale reservation returns the current
 * record (release paths may run more than once). Releasing a held
 * reservation CASCades to its held verification resources.
 */
export function releaseReservation(
  app: AppDatabase,
  reservationId: number,
  reason: string,
  deps: ReservationDeps = {},
): ReservationRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = app
      .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
      .get(reservationId);
    if (row === undefined) {
      throw reservationNotFoundError(reservationId);
    }
    if (row.state === 'held') {
      app
        .statement(
          `UPDATE reservations SET state = 'released', released_at = ?, release_reason = ?
           WHERE id = ?`,
        )
        .run(now, reason, reservationId);
      app
        .statement(
          `UPDATE verification_resources SET state = 'released', released_at = ?
           WHERE reservation_id = ? AND state = 'held'`,
        )
        .run(now, reservationId);
    }
    const updated = app
      .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
      .get(reservationId);
    return toReservation(updated!);
  });
}

/**
 * F4 review #8 (P2): the EXPLICIT ownership-transfer (reconciliation)
 * step. A held reservation is owned by the verified service instance
 * that acquired it (`owner_pid`); a DIFFERENT instance re-acquiring the
 * same run's hold is REFUSED by acquireReservation. This is the
 * deliberate, audited handoff: the reservation must be HELD, and
 * ownership moves to the new owner process. (A DEAD owner's hold is a
 * different case — startup reconciliation marks it stale and a fresh
 * acquisition creates a new reservation; this is for a live handoff.)
 */
export function reconcileReservationOwnership(
  app: AppDatabase,
  reservationId: number,
  input: { newOwnerPid: number },
): ReservationRecord {
  return withWriteTransaction(app, () => {
    const row = app
      .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
      .get(reservationId);
    if (row === undefined) {
      throw reservationNotFoundError(reservationId);
    }
    if (row.state !== 'held') {
      throw invalidReservationError(
        `reservation ${String(reservationId)} is ${row.state}; ownership reconciles a HELD reservation`,
      );
    }
    app
      .statement('UPDATE reservations SET owner_pid = ? WHERE id = ?')
      .run(input.newOwnerPid, reservationId);
    const updated = app
      .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
      .get(reservationId);
    return toReservation(updated!);
  });
}

/**
 * Hold named verification resources under a held reservation.
 *
 * - The reservation must exist and be held (400/404).
 * - A name held by ANOTHER (held) reservation conflicts (typed 409);
 *   names already held by THIS reservation are idempotent.
 * - Empty/whitespace names are refused (400); duplicates within one
 *   call are deduplicated.
 */
export function acquireResources(
  app: AppDatabase,
  input: { reservationId: number; names: string[] },
  deps: ReservationDeps = {},
): ResourceHoldRecord[] {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const names = [...new Set(input.names.map((name) => name.trim()))].filter((name) => name !== '');
  if (names.length === 0) {
    throw invalidReservationError('at least one non-empty resource name is required');
  }
  return withWriteTransaction(app, () => {
    const reservation = app
      .statement<ReservationRow>(`SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = ?`)
      .get(input.reservationId);
    if (reservation === undefined) {
      throw reservationNotFoundError(input.reservationId);
    }
    if (reservation.state !== 'held') {
      throw invalidReservationError(
        `reservation ${String(input.reservationId)} is ${reservation.state}; resources can only be held under a held reservation`,
      );
    }
    for (const name of names) {
      // Cross-reservation conflict guard (defense in depth: the
      // one-held-reservation-per-project invariant normally makes this
      // unreachable — see the test).
      const conflict = app
        .statement<ResourceRow>(
          `SELECT ${RESOURCE_COLUMNS} FROM verification_resources
           WHERE name = ? AND project_id = ? AND state = 'held'`,
        )
        .get(name, reservation.project_id);
      if (conflict !== undefined && conflict.reservation_id !== input.reservationId) {
        throw resourceConflictError(name, conflict.reservation_id);
      }
      // A row for THIS reservation exists (held or released): a released
      // row must NOT block a fresh hold (UNIQUE(reservation_id, name)),
      // so re-acquire it in place.
      const own = app
        .statement<ResourceRow>(
          `SELECT ${RESOURCE_COLUMNS} FROM verification_resources
           WHERE reservation_id = ? AND name = ?`,
        )
        .get(input.reservationId, name);
      if (own !== undefined) {
        if (own.state === 'held') {
          continue; // idempotent: already held by this reservation
        }
        app
          .statement(
            `UPDATE verification_resources SET state = 'held', acquired_at = ?, released_at = ?
             WHERE id = ?`,
          )
          .run(now, null, own.id);
        continue;
      }
      app
        .statement(
          `INSERT INTO verification_resources
             (name, project_id, reservation_id, run_id, state, acquired_at)
           VALUES (?, ?, ?, ?, 'held', ?)`,
        )
        .run(name, reservation.project_id, input.reservationId, reservation.run_id, now);
    }
    return listResources(app, input.reservationId);
  });
}

/** List the resources held under a reservation (any state, id order). */
export function listResources(app: AppDatabase, reservationId: number): ResourceHoldRecord[] {
  return app
    .statement<ResourceRow>(
      `SELECT ${RESOURCE_COLUMNS} FROM verification_resources
       WHERE reservation_id = ? ORDER BY id`,
    )
    .all(reservationId)
    .map(toResource);
}

/** Release the held resources of a reservation (without releasing it). */
export function releaseResources(
  app: AppDatabase,
  reservationId: number,
  deps: ReservationDeps = {},
): number {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const result = app
      .statement(
        `UPDATE verification_resources SET state = 'released', released_at = ?
         WHERE reservation_id = ? AND state = 'held'`,
      )
      .run(now, reservationId);
    return Number(result.changes);
  });
}

export interface ReconcileResult {
  reservations: number;
  resources: number;
}

/**
 * Real process-liveness check (signal 0): ESRCH means no such process
 * (dead); EPERM means the process EXISTS but is not ours to signal
 * (alive); any other error is indeterminate — treated as ALIVE, the
 * conservative direction (never invalidate a hold whose owner cannot be
 * proven dead). The database is a local file, so every owner is on this
 * machine and PID liveness is meaningful. Exported for tests.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Startup reconciliation ("reconcile stale owners at startup"): held
 * reservations whose OWNER PROCESS IS DEAD become `stale` — together
 * with their held resources — for reconciliation (the run-level recovery
 * decisions are F6's; this module only reconciles the workspace
 * ownership records).
 *
 * F4 review #9 (P2): the previous version marked EVERY held reservation
 * stale — correct for a single-process restart, but a SECOND server
 * booting against a database the first server still uses would
 * invalidate the first server's LIVE holds. Reservations now record
 * their owner (migration v9 `owner_pid`), so startup can tell orphans
 * from live holds:
 * - owner provably dead -> stale (the original orphan-cleanup intent);
 * - owner alive -> LEFT HELD (the second-server scenario);
 * - owner NULL (unknown — e.g. a pre-v9 row) -> LEFT HELD (conservative:
 *   never invalidate what cannot be proven orphaned).
 *
 * The liveness check is injectable (tests); production uses real PID
 * liveness. Idempotent: released/stale records are untouched. Returns
 * the reconciled counts.
 */
export function reconcileStaleReservations(
  app: AppDatabase,
  deps: ReservationDeps = {},
): ReconcileResult {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  return withWriteTransaction(app, () => {
    const held = app
      .statement<{ id: number; owner_pid: number | null }>(
        `SELECT id, owner_pid FROM reservations WHERE state = 'held'`,
      )
      .all();
    // Orphans only: a KNOWN owner that is provably dead. Alive or
    // unknown (NULL) owners keep their hold.
    const orphanIds = held
      .filter((row) => row.owner_pid !== null && !alive(row.owner_pid))
      .map((row) => row.id);
    let reservations = 0;
    let resources = 0;
    for (const id of orphanIds) {
      reservations += Number(
        app
          .statement(
            `UPDATE reservations SET state = 'stale', release_reason = 'startup reconciliation'
             WHERE id = ? AND state = 'held'`,
          )
          .run(id).changes,
      );
      resources += Number(
        app
          .statement(
            `UPDATE verification_resources SET state = 'stale'
             WHERE reservation_id = ? AND state = 'held'`,
          )
          .run(id).changes,
      );
    }
    return { reservations, resources };
  });
}
