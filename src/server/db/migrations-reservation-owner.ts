/**
 * Reservation owner migration (version 9) — F4 review gap #9 (P2).
 *
 * Workspace reservation ownership must survive a SECOND server sharing
 * the same database. `reconcileStaleReservations` is the startup hook
 * ("reconcile stale owners at startup"), but marking EVERY held
 * reservation stale is only correct for a single-process restart: when
 * a second server boots against a database the first server is still
 * using, it would invalidate the first server's LIVE reservations.
 *
 * The fix records the OWNING process on each reservation
 * (`reservations.owner_pid`), so startup reconciliation can tell an
 * orphan (owner dead) from a live hold (owner alive) and reconcile only
 * the orphans. The column is nullable: a NULL owner is unknown and is
 * deliberately left held (never invalidate a reservation whose owner
 * cannot be proven dead). Production records `process.pid`; tests
 * inject a token + a liveness predicate.
 *
 * The spec (technical specification, "Workspace and command policy"):
 * "Persist ownership, release on terminal state and reconcile stale
 * owners at startup." — ownership is now persisted per reservation.
 *
 * The final statement keeps the F0 `app_meta.schema_version` marker
 * truthful (bumped to this migration's version), as every migration in
 * the registry does.
 */
import type { Migration } from './migrations.js';

export const reservationOwnerMigration: Migration = {
  version: 9,
  name: 'reservation-owner',
  sql: [
    `
    ALTER TABLE reservations ADD COLUMN owner_pid INTEGER
    `,
    `
    UPDATE app_meta SET value = '9' WHERE key = 'schema_version'
    `,
  ],
};
