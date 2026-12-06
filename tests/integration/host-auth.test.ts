/**
 * F1 host account-command tests (tests/integration/host-auth.test.ts).
 *
 * Covers the CLI contract (technical specification "accounts and
 * credentials", QA Q22/Q23) with injected I/O — no TTY, no real
 * calibration, no sleeps:
 *
 * - setup: happy path (account + calibrated credential stored), second
 *   setup rejected (single-account rule), policy rejection, confirmation
 *   mismatch, empty username — each with the right exit code and output
 *   channel, and no partial writes on failure.
 * - reset: happy path (generation bump + session invalidation + row
 *   preservation), no-account rejection, policy rejection, mismatch —
 *   the credential is untouched when the command fails.
 * - hidden input: non-TTY stdin is refused (the spec requires hidden
 *   input; echoing a password is the rejected failure mode).
 * - dispatcher: missing command -> usage exit code 2.
 *
 * Databases are temp files (the commands open their own connections, so
 * :memory: would not share state with the verification connection).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  main,
  readHiddenLine,
  runAccountSetup,
  runPasswordReset,
  type HostAuthDeps,
} from '../../src/server/cli/host-auth.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { getAccount, loadCredentialByUsername } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type ScryptParams,
} from '../../src/server/auth/credentials.js';
import { createSession, verifySession } from '../../src/server/auth/sessions.js';

const FLOOR_PARAMS: ScryptParams = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const GOOD_PASSWORD = 'correct…rtery';
const MISMATCH_PASSWORD = 'different…lue-1';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-hostauth-'));
  dbPath = join(dir, 'test.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeDeps(overrides: Partial<HostAuthDeps> = {}): {
  deps: HostAuthDeps;
  writes: string[];
  errors: string[];
} {
  const writes: string[] = [];
  const errors: string[] = [];
  const deps: HostAuthDeps = {
    dbPath,
    readLine: async (): Promise<string> => 'owner',
    readHidden: async (): Promise<string> => GOOD_PASSWORD,
    calibrate: async (): Promise<ScryptParams> => FLOOR_PARAMS,
    write: (text: string): void => void writes.push(text),
    writeError: (text: string): void => void errors.push(text),
    ...overrides,
  };
  return { deps, writes, errors };
}

function withDb<T>(fn: (app: AppDatabase) => T): T {
  const app = openDatabase({ path: dbPath });
  try {
    return fn(app);
  } finally {
    app.close();
  }
}

describe('account:setup', () => {
  it('creates the single account with calibrated parameters and exits 0', async () => {
    const { deps, writes, errors } = makeDeps();
    const code = await runAccountSetup(deps);
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(writes.join(' ')).toMatch(/created/i);

    withDb((app) => {
      const account = getAccount(app);
      expect(account).toBeDefined();
      expect(account!.username).toBe('owner');
      const cred = loadCredentialByUsername(app, 'owner');
      expect(cred).toBeDefined();
      expect(cred!.n).toBe(FLOOR_PARAMS.n);
      expect(cred!.r).toBe(SCRYPT_R);
      expect(cred!.p).toBe(SCRYPT_P);
      expect(cred!.salt).toMatch(/^[0-9a-f]{32}$/);
      expect(cred!.generation).toBe(1);
    });
  });

  it('rejects the second setup without touching the first account', async () => {
    await runAccountSetup(makeDeps().deps);
    const { deps, errors } = makeDeps({
      readLine: async (): Promise<string> => 'intruder',
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/already exists/i);

    withDb((app) => {
      expect(getAccount(app)!.username).toBe('owner');
      expect(loadCredentialByUsername(app, 'intruder')).toBeUndefined();
    });
  });

  it('refuses a password that fails the policy and writes nothing', async () => {
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => 'short',
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/at least 8 characters/i);
    withDb((app) => {
      expect(getAccount(app)).toBeUndefined();
    });
  });

  it('refuses mismatched confirmations and writes nothing', async () => {
    let call = 0;
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => {
        call += 1;
        return call === 1 ? GOOD_PASSWORD : MISMATCH_PASSWORD;
      },
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/did not match/i);
    withDb((app) => {
      expect(getAccount(app)).toBeUndefined();
    });
  });

  it('refuses an empty username', async () => {
    const { deps, errors } = makeDeps({
      readLine: async (): Promise<string> => '   ',
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/empty/i);
    withDb((app) => {
      expect(getAccount(app)).toBeUndefined();
    });
  });

  it('refuses a username over the login API cap and writes nothing', async () => {
    // Same bound as the login body schema (F1 review finding 1): setup
    // must not create an account the API would reject at the door.
    const { deps, errors } = makeDeps({
      readLine: async (): Promise<string> => 'x'.repeat(65),
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/at most 64 characters/);
    withDb((app) => {
      expect(getAccount(app)).toBeUndefined();
    });
  });

  it('refuses a sign-in value over the login API cap and writes nothing', async () => {
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => 'x'.repeat(1025),
    });
    const code = await runAccountSetup(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/at most 1024 characters/);
    withDb((app) => {
      expect(getAccount(app)).toBeUndefined();
    });
  });
});

describe('account:reset', () => {
  /** Seed an account plus one live session; returns the session token. */
  async function seedAccountWithSession(): Promise<string> {
    await runAccountSetup(makeDeps().deps);
    let token = '';
    withDb((app) => {
      const account = getAccount(app)!;
      const cred = loadCredentialByUsername(app, account.username)!;
      token = createSession(app, { accountId: account.id, generation: cred.generation }).token;
    });
    return token;
  }

  it('resets the password, bumps the generation and revokes sessions (exit 0)', async () => {
    const token = await seedAccountWithSession();
    const { deps, writes, errors } = makeDeps({
      readHidden: async (): Promise<string> => 'brand-new-value-9',
    });
    const code = await runPasswordReset(deps);
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(writes.join(' ')).toMatch(/reset/i);

    withDb((app) => {
      const cred = loadCredentialByUsername(app, 'owner')!;
      expect(cred.generation).toBe(2);
      expect(cred.salt).not.toBe('');
      // The pre-reset session is gone.
      expect(verifySession(app, token)).toEqual({ valid: false, reason: 'unknown' });
      // The account itself survives ("without deleting project data").
      expect(getAccount(app)!.username).toBe('owner');
    });
  });

  it('rejects a reset when no account exists', async () => {
    const { deps, errors } = makeDeps();
    const code = await runPasswordReset(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/no account/i);
  });

  it('leaves the credential untouched when the new password fails policy', async () => {
    await seedAccountWithSession();
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => 'short',
    });
    const code = await runPasswordReset(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/at least 8 characters/i);
    withDb((app) => {
      expect(loadCredentialByUsername(app, 'owner')!.generation).toBe(1);
    });
  });

  it('leaves the credential untouched when confirmations mismatch', async () => {
    await seedAccountWithSession();
    let call = 0;
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => {
        call += 1;
        return call === 1 ? 'brand-new-value-9' : MISMATCH_PASSWORD;
      },
    });
    const code = await runPasswordReset(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/did not match/i);
    withDb((app) => {
      expect(loadCredentialByUsername(app, 'owner')!.generation).toBe(1);
    });
  });

  it('leaves the credential untouched when the new value exceeds the login cap', async () => {
    // A reset must not revoke every session to install a value the login
    // API would reject (F1 review finding 1).
    await seedAccountWithSession();
    const { deps, errors } = makeDeps({
      readHidden: async (): Promise<string> => 'x'.repeat(1025),
    });
    const code = await runPasswordReset(deps);
    expect(code).toBe(1);
    expect(errors.join(' ')).toMatch(/at most 1024 characters/);
    withDb((app) => {
      expect(loadCredentialByUsername(app, 'owner')!.generation).toBe(1);
    });
  });
});

describe('hidden input and dispatcher', () => {
  it('refuses hidden input when stdin is not a TTY', async () => {
    // vitest runs without a TTY: the reader must refuse rather than echo.
    expect(process.stdin.isTTY).not.toBe(true);
    await expect(readHiddenLine('New password: ')).rejects.toThrow(/interactive terminal/i);
  });

  it('exits with the usage code when no known command is given', async () => {
    const code = await main(['node', 'host-auth.ts']);
    expect(code).toBe(2);
  });
});
