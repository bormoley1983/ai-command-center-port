/**
 * Account/credential persistence (F1, technical specification "accounts
 * and credentials").
 *
 * The single local owner account is created by the first-run host setup
 * command and its password changed by the host reset command; this module
 * is the ONLY database surface for accounts/credentials (routes and CLI
 * both go through it).
 *
 * Contract highlights:
 * - Single-account rule ("first setup succeeds, second setup is
 *   rejected"): enforced INSIDE the create transaction (COUNT under
 *   BEGIN IMMEDIATE), so concurrent setups serialize on the SQLite
 *   writer lock and exactly one wins — the same in-transaction re-check
 *   pattern the F0 migration runner uses.
 * - Password reset increments the credential generation and deletes the
 *   account's sessions IN THE SAME TRANSACTION ("reset increments the
 *   credential generation and atomically invalidates existing
 *   sessions"). Other rows (app_meta, future F2 domain data) are never
 *   touched — "reset ... without deleting project data".
 * - Credential material (hash/salt/N/r/p) is opaque here; the crypto
 *   lives in credentials.ts. Tests may store synthetic material.
 */
import type { AppDatabase } from '../db/database.js';
import {
  MAX_USERNAME_LENGTH,
  type HashedCredential,
  type StoredCredentialMaterial,
} from './credentials.js';
import { accountAlreadyExistsError, noAccountError } from './errors.js';

export type UsernamePolicyResult = { ok: true } | { ok: false; reason: string };

/**
 * Username policy — the login API's contract: the body schema caps
 * usernames at MAX_USERNAME_LENGTH characters, and the host commands
 * must not create an account that API could not accept (F1 review
 * finding 1). Enforced by the host commands before writing AND by
 * createAccount itself (this module is the only database surface for
 * accounts, so the check is the last writer's line of defence).
 */
export function validateUsername(username: string): UsernamePolicyResult {
  if (username.length === 0) {
    return { ok: false, reason: 'Username must not be empty.' };
  }
  if (username.length > MAX_USERNAME_LENGTH) {
    return {
      ok: false,
      reason: `Username must be at most ${MAX_USERNAME_LENGTH} characters long`,
    };
  }
  return { ok: true };
}

export interface AccountRecord {
  id: number;
  username: string;
  createdAt: string;
}

/** Credential row joined with its account: everything verification needs. */
export interface CredentialRecord extends StoredCredentialMaterial {
  accountId: number;
  username: string;
  generation: number;
}

interface CredentialRow {
  accountId: number;
  username: string;
  n: number;
  r: number;
  p: number;
  salt: string;
  hash: string;
  generation: number;
}

const CREDENTIAL_SELECT = `
  SELECT a.id AS accountId, a.username AS username,
         c.scrypt_n AS n, c.scrypt_r AS r, c.scrypt_p AS p,
         c.salt AS salt, c.hash AS hash, c.generation AS generation
  FROM accounts a
  JOIN credentials c ON c.account_id = a.id
`;

/** Number of accounts (0 on a fresh install, 1 once setup ran). */
export function countAccounts(app: AppDatabase): number {
  return app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM accounts').get()!.c;
}

/** The account record, or undefined before first-run setup. */
export function getAccount(app: AppDatabase): AccountRecord | undefined {
  return app
    .statement<AccountRecord>(
      'SELECT id, username AS username, created_at AS createdAt FROM accounts LIMIT 1',
    )
    .get();
}

/**
 * Create the single account with its credential, atomically. Throws
 * AccountAlreadyExistsError when an account exists (the second setup is
 * rejected); the database is unchanged in that case.
 */
export function createAccount(
  app: AppDatabase,
  input: { username: string; credential: HashedCredential },
): number {
  const usernamePolicy = validateUsername(input.username);
  if (!usernamePolicy.ok) {
    // Defence in depth: the host commands validate before writing, and
    // the login schema bounds the HTTP path. Reaching here means a
    // caller bypassed both — fail loudly rather than store an account
    // the login API would reject.
    throw new Error(usernamePolicy.reason);
  }
  app.db.exec('BEGIN IMMEDIATE');
  try {
    const existing = app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM accounts').get()!;
    if (existing.c > 0) {
      app.db.exec('ROLLBACK');
      throw accountAlreadyExistsError();
    }
    const result = app.statement('INSERT INTO accounts (username) VALUES (?)').run(input.username);
    const accountId = Number(result.lastInsertRowid);
    app
      .statement(
        `INSERT INTO credentials (account_id, scrypt_n, scrypt_r, scrypt_p, salt, hash)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        accountId,
        input.credential.n,
        input.credential.r,
        input.credential.p,
        input.credential.salt,
        input.credential.hash,
      );
    app.db.exec('COMMIT');
    return accountId;
  } catch (err) {
    try {
      app.db.exec('ROLLBACK');
    } catch {
      // The transaction may already be aborted (constraint violation);
      // rolling back a failed BEGIN is a no-op (F0 migration-runner pattern).
    }
    throw err;
  }
}

/** Credential + username for login, or undefined when the account is unknown. */
export function loadCredentialByUsername(
  app: AppDatabase,
  username: string,
): CredentialRecord | undefined {
  const row = app
    .statement<CredentialRow>(`${CREDENTIAL_SELECT} WHERE a.username = ?`)
    .get(username);
  return row === undefined ? undefined : { ...row };
}

/** Credential for session verification (generation check), by account id. */
export function loadCredentialByAccountId(
  app: AppDatabase,
  accountId: number,
): CredentialRecord | undefined {
  const row = app.statement<CredentialRow>(`${CREDENTIAL_SELECT} WHERE a.id = ?`).get(accountId);
  return row === undefined ? undefined : { ...row };
}

/**
 * Reset the account password: new credential material, generation bumped,
 * all of the account's sessions deleted — one atomic transaction. Other
 * rows are never touched. Throws NoAccountError when no account exists.
 */
export function resetPassword(
  app: AppDatabase,
  input: { credential: HashedCredential },
): { generation: number } {
  app.db.exec('BEGIN IMMEDIATE');
  try {
    const account = app.statement<{ id: number }>('SELECT id FROM accounts LIMIT 1').get();
    if (account === undefined) {
      app.db.exec('ROLLBACK');
      throw noAccountError();
    }
    const updated = app
      .statement(
        `UPDATE credentials
         SET scrypt_n = ?, scrypt_r = ?, scrypt_p = ?, salt = ?, hash = ?,
             generation = generation + 1,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE account_id = ?`,
      )
      .run(
        input.credential.n,
        input.credential.r,
        input.credential.p,
        input.credential.salt,
        input.credential.hash,
        account.id,
      );
    if (Number(updated.changes) !== 1) {
      app.db.exec('ROLLBACK');
      throw new Error(
        `Password reset expected exactly one credential row, got ${String(updated.changes)}`,
      );
    }
    app.statement('DELETE FROM sessions WHERE account_id = ?').run(account.id);
    app.db.exec('COMMIT');
    const generation = app
      .statement<{ generation: number }>('SELECT generation FROM credentials WHERE account_id = ?')
      .get(account.id)!.generation;
    return { generation };
  } catch (err) {
    try {
      app.db.exec('ROLLBACK');
    } catch {
      // See createAccount.
    }
    throw err;
  }
}
