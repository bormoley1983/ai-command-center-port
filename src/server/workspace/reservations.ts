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
 * - `reconcileStaleReservations` is the STARTUP hook: after a restart
 *   every held owner is dead, so held reservations (and their held
 *   resources) become `stale` for reconciliation. The associated RUN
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
  'id, project_id, run_id, root_path, state, acquired_at, released_at, release_reason';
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

    const existing = app
      .statement<ReservationRow>(
        `SELECT ${RESERVATION_COLUMNS} FROM reservations
         WHERE project_id = ? AND state = 'held'`,
      )
      .get(input.projectId);
    if (existing !== undefined) {
      if (existing.run_id === input.runId) {
        // Idempotent re-acquire by the SAME run: return the existing
        // reservation (retries preserve prior outcomes).
        return toReservation(existing);
      }
      throw reservationConflictError(input.runId, existing.run_id);
    }

    const id = Number(
      app
        .statement(
          `INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at)
           VALUES (?, ?, ?, 'held', ?)`,
        )
        .run(input.projectId, input.runId, project.root_path, now).lastInsertRowid,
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
 * Startup reconciliation ("reconcile stale owners at startup"): after
 * a restart every held owner is dead, so held reservations — and their
 * held resources — become `stale` for reconciliation (the run-level
 * recovery decisions are F6). Idempotent: released/stale records are
 * untouched. Returns the reconciled counts.
 */
export function reconcileStaleReservations(app: AppDatabase): ReconcileResult {
  return withWriteTransaction(app, () => {
    const reservations = Number(
      app
        .statement(
          `UPDATE reservations SET state = 'stale', release_reason = 'startup reconciliation'
       WHERE state = 'held'`,
        )
        .run().changes,
    );
    const resources = Number(
      app
        .statement(
          `UPDATE verification_resources SET state = 'stale'
       WHERE state = 'held'`,
        )
        .run().changes,
    );
    return { reservations, resources };
  });
}
