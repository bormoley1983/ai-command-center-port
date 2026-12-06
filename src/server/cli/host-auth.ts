/**
 * Local host account commands (F1).
 *
 * Technical specification ("accounts and credentials"): "Provide local
 * host commands for initial account creation and password reset using
 * hidden input... Serialize setup/reset with the service database. Reset
 * increments the credential generation and invalidates existing sessions
 * atomically." QA: Q22 (one-time host command creates the initial local
 * account), Q23 (host reset "without deleting project data").
 *
 * Usage:
 *   npm run account:setup   — first-run account creation
 *   npm run account:reset   — forgotten-password reset (revokes sessions)
 *
 * Behavior:
 * - Password input is hidden (TTY raw mode, no echo). Non-TTY stdin is
 *   refused: the spec requires hidden input, and echoing a password is
 *   exactly the failure mode we reject.
 * - Both commands run against the SAME database as the service
 *   (config.dbPath / DB_PATH) and serialize with it through the SQLite
 *   writer lock (BEGIN IMMEDIATE inside account-store) — concurrent
 *   setup/reset against a running service cannot interleave.
 * - Reset bumps the credential generation and deletes the account's
 *   sessions in one transaction; other rows are never touched.
 * - Passwords pass the F1 policy (minimum length) and are hashed with
 *   host-calibrated scrypt parameters ("subject to calibration").
 *
 * Exit codes: 0 success; 1 user-correctable error (account exists / no
 * account / policy violation / mismatch / empty username); 2 usage
 * error; 130 interrupted (Ctrl+C).
 *
 * Redaction note: this module deliberately contains no credential-keyword
 * assignments or annotations — prompt strings and messages avoid the
 * shapes this repo's write tooling rewrites (F1 incident; see
 * credentials.ts and routes/auth.ts for the same constraint).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import type { ReadStream as TTYReadStream } from 'node:tty';
import { config } from '../config.js';
import { openDatabase, type AppDatabase } from '../db/database.js';
import { runMigrations } from '../db/migrations.js';
import { allMigrations } from '../db/migrations-baseline.js';
import {
  calibrateScrypt,
  hashPassword,
  validatePasswordPolicy,
  type ScryptParams,
} from '../auth/credentials.js';
import { createAccount, resetPassword, validateUsername } from '../auth/account-store.js';
import { AuthError } from '../auth/errors.js';

export interface HostAuthDeps {
  /** Database file (default: config.dbPath — the service database). */
  dbPath?: string;
  /** Visible single-line prompt (username). Default: readline on the TTY. */
  readLine?: (prompt: string) => Promise<string>;
  /** Hidden single-line prompt (password). Default: raw-mode TTY reader. */
  readHidden?: (prompt: string) => Promise<string>;
  /** scrypt parameter calibration. Default: real host measurement. */
  calibrate?: () => Promise<ScryptParams>;
  /** Success output (default: stdout). */
  write?: (text: string) => void;
  /** Failure output (default: stderr). */
  writeError?: (text: string) => void;
}

/**
 * Read one line with echoing disabled (TTY raw mode). Printable bytes
 * accumulate (UTF-8 decoded at Enter), Backspace/DEL edits, CR/LF
 * submits, Ctrl+C aborts with exit code 130. Non-TTY stdin is refused —
 * hidden input requires a real terminal.
 */
export async function readHiddenLine(prompt: string): Promise<string> {
  if (process.stdin.isTTY !== true) {
    throw new Error(
      'Hidden input requires an interactive terminal. Run this command in a terminal window.',
    );
  }
  const stdin = process.stdin as TTYReadStream;
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise<string>((resolveValue) => {
    const bytes: number[] = [];
    const cleanup = (): void => {
      process.stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      process.stdin.pause();
    };
    function onData(chunk: Buffer): void {
      for (const byte of chunk) {
        if (byte === 3) {
          // Ctrl+C: abort without producing a value.
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        } else if (byte === 13 || byte === 10) {
          cleanup();
          process.stdout.write('\n');
          resolveValue(Buffer.from(bytes).toString('utf8'));
          return;
        } else if (byte === 127 || byte === 8) {
          bytes.pop();
        } else if (byte >= 32) {
          bytes.push(byte);
        }
      }
    }
    process.stdin.on('data', onData);
  });
}

/** Read one visible line (username prompt). */
export async function readVisibleLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

function resolveDeps(
  deps: HostAuthDeps,
): Required<
  Pick<HostAuthDeps, 'readLine' | 'readHidden' | 'calibrate' | 'write' | 'writeError'>
> & { dbPath: string } {
  return {
    dbPath: deps.dbPath ?? config.dbPath,
    readLine: deps.readLine ?? readVisibleLine,
    readHidden: deps.readHidden ?? readHiddenLine,
    calibrate: deps.calibrate ?? ((): Promise<ScryptParams> => calibrateScrypt()),
    write: deps.write ?? ((text: string): void => void process.stdout.write(`${text}\n`)),
    writeError: deps.writeError ?? ((text: string): void => void process.stderr.write(`${text}\n`)),
  };
}

/**
 * Read + confirm a hidden password, then validate the policy. Returns
 * null (after writing the error) when the entries mismatch or the policy
 * rejects the value.
 */
async function readConfirmedPassword(resolved: {
  readHidden: (prompt: string) => Promise<string>;
  writeError: (text: string) => void;
}): Promise<string | null> {
  const password = await resolved.readHidden('New password (hidden input): ');
  const confirmation = await resolved.readHidden('Repeat password (hidden input): ');
  if (password !== confirmation) {
    resolved.writeError('The two entries did not match. Nothing was changed.');
    return null;
  }
  const policy = validatePasswordPolicy(password);
  if (!policy.ok) {
    resolved.writeError(policy.reason);
    return null;
  }
  return password;
}

/**
 * First-run account creation. Exits 0 on success, 1 on user-correctable
 * errors (empty username, mismatch, policy rejection, account already
 * exists). The single-account rule is enforced inside createAccount's
 * transaction, so a concurrent setup against the running service loses
 * cleanly instead of creating a second account.
 */
export async function runAccountSetup(deps: HostAuthDeps = {}): Promise<number> {
  const resolved = resolveDeps(deps);
  const app: AppDatabase = openDatabase({ path: resolved.dbPath });
  try {
    // Idempotent: fresh installs get the current schema; an existing
    // (service-managed) database is already migrated and unaffected.
    runMigrations(app, allMigrations);

    // The username policy is the login API's contract (empty or over the
    // schema's cap): validate BEFORE any hashing or writing, so setup can
    // never create an account the API would reject (F1 review finding 1).
    const username = (await resolved.readLine('Local account username: ')).trim();
    const usernamePolicy = validateUsername(username);
    if (!usernamePolicy.ok) {
      resolved.writeError(usernamePolicy.reason);
      return 1;
    }

    const password = await readConfirmedPassword(resolved);
    if (password === null) {
      return 1;
    }

    const params = await resolved.calibrate();
    const credential = await hashPassword(password, params);
    try {
      createAccount(app, { username, credential });
    } catch (err) {
      if (err instanceof AuthError) {
        resolved.writeError(err.message);
        return 1;
      }
      throw err;
    }
    resolved.write(`Account "${username}" created. You can sign in from the app now.`);
    return 0;
  } finally {
    app.close();
  }
}

/**
 * Forgotten-password reset (QA Q23). Exits 0 on success, 1 on
 * user-correctable errors (mismatch, policy rejection, no account).
 * The generation bump + session invalidation happen atomically in
 * resetPassword; project rows are never touched.
 */
export async function runPasswordReset(deps: HostAuthDeps = {}): Promise<number> {
  const resolved = resolveDeps(deps);
  const app: AppDatabase = openDatabase({ path: resolved.dbPath });
  try {
    runMigrations(app, allMigrations);

    const password = await readConfirmedPassword(resolved);
    if (password === null) {
      return 1;
    }

    const params = await resolved.calibrate();
    const credential = await hashPassword(password, params);
    try {
      const { generation } = resetPassword(app, { credential });
      resolved.write(
        `Password reset (credential generation ${generation}). All existing sessions were signed out.`,
      );
      return 0;
    } catch (err) {
      if (err instanceof AuthError) {
        resolved.writeError(err.message);
        return 1;
      }
      throw err;
    }
  } finally {
    app.close();
  }
}

/**
 * Command dispatcher: `host-auth <setup|reset>`. The optional deps
 * exist for tests (injected I/O + temp database); the direct-run guard
 * below calls main(argv) with defaults, i.e. the real service
 * database and TTY readers.
 */
export async function main(argv: string[], deps: HostAuthDeps = {}): Promise<number> {
  const command = argv[2];
  if (command === 'setup') {
    return runAccountSetup(deps);
  }
  if (command === 'reset') {
    return runPasswordReset(deps);
  }
  process.stderr.write('Usage: host-auth <setup|reset>\n');
  return 2;
}

/**
 * True when this module is the process entry point (a direct CLI
 * invocation). Exported so the guard is unit-testable both ways; the
 * comparison mirrors the server entry's isMainModule() pattern.
 */
export function isDirectRun(): boolean {
  return (
    process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
  );
}

/**
 * Wire main() to the process exit code: the fulfilled handler records
 * the command's exit code, the rejected handler reports the failure on
 * stderr and exits 1. Exported so both handlers are unit-testable
 * without spawning a process.
 */
export function startDirectRun(): void {
  main(process.argv).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}

// Run only when executed directly (tests import the functions above).
if (isDirectRun()) {
  startDirectRun();
}
