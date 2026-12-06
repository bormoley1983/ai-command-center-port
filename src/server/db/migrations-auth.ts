/**
 * Auth migration (version 2) — F1 local account, credentials, sessions.
 *
 * Schema contract (per the first-deliverable technical specification,
 * "accounts and credentials" / "sessions"):
 *
 * - `accounts` holds the single local owner. The first-deliverable product
 *   rule is ONE account per installation ("first setup succeeds, second
 *   setup is rejected"); that rule is enforced by the setup command inside
 *   its write transaction (serialized by the SQLite writer lock), not by a
 *   constraint — a UNIQUE index on a constant expression would be clever
 *   but opaque. `username` is UNIQUE as defense-in-depth.
 *
 * - `credentials` is 1:1 with the account (account_id is both PK and FK).
 *   It stores the memory-hard hash parameters PER CREDENTIAL (scrypt N/r/p)
 *   plus a unique random salt and the derived hash, so parameters can be
 *   recalibrated on password reset without breaking verification of the
 *   stored hash, and old parameters never have to be guessed.
 *   `generation` increments on every password reset; sessions record the
 *   generation they were issued under, so a reset atomically invalidates
 *   every existing session even if a session row somehow outlives the
 *   reset's DELETE (e.g. a login transaction interleaving with the reset).
 *
 * - `sessions` stores only a SHA-256 hash of the opaque token (the token
 *   itself exists only in the cookie), the issuing account, the credential
 *   generation, and the timestamps the session policy needs:
 *   `created_at` (absolute expiry basis), `last_seen_at` (idle expiry
 *   basis) and `expires_at` (absolute deadline, created + absolute limit).
 *   Session timestamps are written by the session service from its
 *   injectable clock — they carry NO database default, because a DB-side
 *   default would bypass the clock the expiry tests control.
 *
 *   Expiry policy (idle 12h / absolute 24h) lives in the session service,
 *   not here: the schema records the facts, the policy decides.
 *
 * - `idx_sessions_account` supports per-account invalidation (password
 *   reset) and future cleanup sweeps. Expired-row cleanup is lazy
 *   (a failed verification deletes its own row) plus a startup sweep;
 *   no expiry index is needed at first-deliverable scale.
 *
 * - The final statement keeps the F0 `app_meta.schema_version` marker
 *   truthful: it is bumped to '2' so the metadata never disagrees with
 *   `schema_migrations`. (Nothing reads the marker yet; it exists so a
 *   human inspecting the database sees the real schema level.)
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const authMigration: Migration = {
  version: 2,
  name: 'auth',
  sql: [
    `
    CREATE TABLE accounts (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    `,
    `
    CREATE TABLE credentials (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
      scrypt_n INTEGER NOT NULL,
      scrypt_r INTEGER NOT NULL,
      scrypt_p INTEGER NOT NULL,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    `,
    `
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      generation INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_sessions_account ON sessions (account_id)
    `,
    `
    UPDATE app_meta SET value = '2' WHERE key = 'schema_version'
    `,
  ],
};
