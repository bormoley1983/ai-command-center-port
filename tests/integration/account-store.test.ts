/**
 * F1 account-store tests (tests/integration/account-store.test.ts).
 *
 * Covers the persistence contract of account-store.ts:
 * - first-run setup succeeds; the second setup is rejected (single-account
 *   rule enforced inside the create transaction)
 * - credential lookup by username (login) and by account id (session
 *   generation check)
 * - password reset: generation bump + new material + session invalidation
 *   in one transaction, other rows preserved ("without deleting project
 *   data"), and the no-account rejection
 *
 * Credential material here is synthetic (the store treats it as opaque;
 * the crypto is credentials.ts and is tested in tests/unit/credentials.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  countAccounts,
  createAccount,
  getAccount,
  loadCredentialByAccountId,
  loadCredentialByUsername,
  resetPassword,
} from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type HashedCredential,
} from '../../src/server/auth/credentials.js';
import { createSession, verifySession } from '../../src/server/auth/sessions.js';
import { AuthError } from '../../src/server/auth/errors.js';

/** Synthetic credential material (opaque to the store). */
function material(tag: string): HashedCredential {
  return {
    salt: tag.padEnd(32, '0').slice(0, 32),
    hash: `h${tag}`.padEnd(64, '0').slice(0, 64),
    n: CALIBRATION_LADDER[0]!,
    r: SCRYPT_R,
    p: SCRYPT_P,
  };
}

let app: AppDatabase;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});

afterEach(() => {
  app.close();
});

describe('account-store: first-run setup', () => {
  it('starts with no account and creates the single account on first setup', () => {
    expect(countAccounts(app)).toBe(0);
    expect(getAccount(app)).toBeUndefined();

    const accountId = createAccount(app, { username: 'owner', credential: material('first') });
    expect(accountId).toBeGreaterThan(0);
    expect(countAccounts(app)).toBe(1);

    const account = getAccount(app);
    expect(account).toBeDefined();
    expect(account!.username).toBe('owner');
    expect(account!.id).toBe(accountId);
    expect(account!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('rejects a username over the login API cap before writing anything', () => {
    // The login body schema caps usernames at 64 characters; a host
    // account above the cap could never sign in, so the last writer
    // must refuse it (F1 review finding 1).
    expect(() =>
      createAccount(app, { username: 'x'.repeat(65), credential: material('too-long') }),
    ).toThrow(/at most 64 characters/);
    expect(countAccounts(app)).toBe(0);
    // The cap itself is accepted.
    const accountId = createAccount(app, {
      username: 'x'.repeat(64),
      credential: material('at-cap'),
    });
    expect(accountId).toBeGreaterThan(0);
  });

  it('rejects the second setup and leaves the database unchanged', () => {
    createAccount(app, { username: 'owner', credential: material('first') });

    expect(() =>
      createAccount(app, { username: 'intruder', credential: material('second') }),
    ).toThrowError(AuthError);
    try {
      createAccount(app, { username: 'intruder', credential: material('second') });
      expect.unreachable('second setup should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).statusCode).toBe(409);
      expect((err as AuthError).message).toMatch(/already exists/i);
    }

    // Exactly one account, still the first one, with its original credential.
    expect(countAccounts(app)).toBe(1);
    expect(getAccount(app)!.username).toBe('owner');
    const cred = loadCredentialByUsername(app, 'owner')!;
    expect(cred.salt).toBe(material('first').salt);
    expect(loadCredentialByUsername(app, 'intruder')).toBeUndefined();
  });
});

describe('account-store: credential lookup', () => {
  it('loads the credential with username, material and generation', () => {
    const accountId = createAccount(app, { username: 'owner', credential: material('first') });
    const cred = loadCredentialByUsername(app, 'owner');
    expect(cred).toBeDefined();
    expect(cred!.accountId).toBe(accountId);
    expect(cred!.username).toBe('owner');
    expect(cred!.n).toBe(CALIBRATION_LADDER[0]);
    expect(cred!.r).toBe(SCRYPT_R);
    expect(cred!.p).toBe(SCRYPT_P);
    expect(cred!.salt).toBe(material('first').salt);
    expect(cred!.hash).toBe(material('first').hash);
    expect(cred!.generation).toBe(1);

    expect(loadCredentialByUsername(app, 'nobody')).toBeUndefined();
  });

  it('loads the credential by account id for the session generation check', () => {
    const accountId = createAccount(app, { username: 'owner', credential: material('first') });
    expect(loadCredentialByAccountId(app, accountId)!.username).toBe('owner');
    expect(loadCredentialByAccountId(app, 999)).toBeUndefined();
  });
});

describe('account-store: password reset', () => {
  it('bumps the generation, replaces the material and invalidates sessions atomically', () => {
    const accountId = createAccount(app, { username: 'owner', credential: material('first') });
    // Two live sessions under generation 1.
    const s1 = createSession(app, { accountId, generation: 1 });
    const s2 = createSession(app, { accountId, generation: 1 });
    expect(verifySession(app, s1.token).valid).toBe(true);
    expect(verifySession(app, s2.token).valid).toBe(true);

    const { generation } = resetPassword(app, { credential: material('reset') });
    expect(generation).toBe(2);

    // New material is stored; the old one is gone.
    const cred = loadCredentialByUsername(app, 'owner')!;
    expect(cred.generation).toBe(2);
    expect(cred.salt).toBe(material('reset').salt);
    expect(cred.hash).toBe(material('reset').hash);

    // Both sessions are invalid (rows deleted by the reset transaction).
    expect(verifySession(app, s1.token)).toEqual({ valid: false, reason: 'unknown' });
    expect(verifySession(app, s2.token)).toEqual({ valid: false, reason: 'unknown' });
    const sessionCount = app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM sessions').get()!;
    expect(sessionCount.c).toBe(0);
  });

  it('preserves other rows ("reset ... without deleting project data")', () => {
    createAccount(app, { username: 'owner', credential: material('first') });
    app
      .statement("INSERT INTO app_meta (key, value) VALUES ('interchange_marker', 'keep-me')")
      .run();

    resetPassword(app, { credential: material('reset') });

    const marker = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'interchange_marker'")
      .get()!;
    expect(marker.value).toBe('keep-me');
    expect(getAccount(app)!.username).toBe('owner');
    expect(countAccounts(app)).toBe(1);
  });

  it('rejects a reset when no account exists', () => {
    try {
      resetPassword(app, { credential: material('reset') });
      expect.unreachable('reset without an account should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).statusCode).toBe(409);
      expect((err as AuthError).message).toMatch(/no account/i);
    }
    expect(countAccounts(app)).toBe(0);
  });

  it('fails loudly when the credential row is missing for an existing account', () => {
    createAccount(app, { username: 'owner', credential: material('first') });
    app.statement('DELETE FROM credentials').run();
    expect(() => resetPassword(app, { credential: material('reset') })).toThrow(
      /expected exactly one credential row/,
    );
  });
});
