/**
 * F1 credential service tests (tests/unit/credentials.test.ts).
 *
 * Timing-sensitive logic (calibration selection) is tested with an injected
 * clock so the suite is deterministic on every CI platform; real-hash tests
 * use the floor parameters to stay fast. Per the bootstrap skill's pitfall
 * list, no tight performance bounds are asserted in-run.
 */
import { describe, it, expect } from 'vitest';
import {
  CALIBRATION_LADDER,
  DUMMY_CREDENTIAL,
  SCRYPT_KEYLEN,
  SCRYPT_P,
  SCRYPT_R,
  SALT_BYTES,
  calibrateScrypt,
  defaultParams,
  dummyVerify,
  hashPassword,
  maxmemFor,
  measureHashMs,
  validatePasswordPolicy,
  verifyPassword,
} from '../../src/server/auth/credentials.js';

/** Floor parameters keep real-hash tests fast everywhere. */
const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };

describe('hashPassword', () => {
  it('produces hex salt and derived key of the configured lengths', async () => {
    const hashed = await hashPassword('correct horse battery', FLOOR);
    expect(hashed.salt).toMatch(new RegExp(`^[0-9a-f]{${SALT_BYTES * 2}}$`));
    expect(hashed.hash).toMatch(new RegExp(`^[0-9a-f]{${SCRYPT_KEYLEN * 2}}$`));
    expect(hashed.n).toBe(FLOOR.n);
    expect(hashed.r).toBe(SCRYPT_R);
    expect(hashed.p).toBe(SCRYPT_P);
  });

  it('uses a fresh random salt per hash', async () => {
    const a = await hashPassword('same-password', FLOOR);
    const b = await hashPassword('same-password', FLOOR);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });
});

describe('verifyPassword', () => {
  it('accepts the correct password and rejects a wrong one', async () => {
    const hashed = await hashPassword('open-sesame', FLOOR);
    await expect(verifyPassword('open-sesame', hashed)).resolves.toBe(true);
    await expect(verifyPassword('Open-Sesame', hashed)).resolves.toBe(false);
    await expect(verifyPassword('', hashed)).resolves.toBe(false);
  });

  it('rejects when the stored parameters differ from the hashing parameters', async () => {
    const hashed = await hashPassword('open-sesame', FLOOR);
    // Same salt/hash but a different N re-derives a different key.
    await expect(verifyPassword('open-sesame', { ...hashed, n: FLOOR.n * 2 })).resolves.toBe(false);
  });

  it('reads a corrupt (wrong-length) stored hash as a wrong password, not a throw', async () => {
    const hashed = await hashPassword('open-sesame', FLOOR);
    await expect(verifyPassword('open-sesame', { ...hashed, hash: 'deadbeef' })).resolves.toBe(
      false,
    );
    await expect(verifyPassword('open-sesame', { ...hashed, hash: '' })).resolves.toBe(false);
  });
});

describe('dummyVerify (unknown-account timing mitigation)', () => {
  it('runs the dummy hash without throwing and never verifies a real password', async () => {
    await expect(dummyVerify('anything')).resolves.toBeUndefined();
    await expect(verifyPassword('anything', DUMMY_CREDENTIAL)).resolves.toBe(false);
    expect(DUMMY_CREDENTIAL.n).toBe(CALIBRATION_LADDER[0]);
    expect(DUMMY_CREDENTIAL.r).toBe(SCRYPT_R);
    expect(DUMMY_CREDENTIAL.p).toBe(SCRYPT_P);
  });
});

describe('calibration', () => {
  it('measureHashMs reports elapsed time from the injected clock', async () => {
    // Clock advances 100 ms per call: each sample measures exactly 100 ms.
    let t = 0;
    const elapsed = await measureHashMs(FLOOR.n, { now: () => (t += 100) });
    expect(elapsed).toBe(100);
  });

  it('picks the ceiling when every rung meets the target', async () => {
    // Fake 100 ms hashes against a 150 ms target: all rungs pass.
    let t = 0;
    const params = await calibrateScrypt({ targetMs: 150, now: () => (t += 100) });
    expect(params).toEqual({ n: CALIBRATION_LADDER.at(-1), r: SCRYPT_R, p: SCRYPT_P });
  });

  it('falls back to the floor when even the weakest rung misses the target', async () => {
    // Fake 100 ms hashes against a 50 ms target: first rung misses -> floor.
    let t = 0;
    const params = await calibrateScrypt({ targetMs: 50, now: () => (t += 100) });
    expect(params).toEqual({ n: CALIBRATION_LADDER[0], r: SCRYPT_R, p: SCRYPT_P });
  });

  it('walks the ladder and stops at the first rung over the target', async () => {
    // Explicit clock sequence: each sample's delta is (end - start).
    // Rung 1 samples measure 100 ms, rung 2 measures 200 ms (both <= 250
    // target), rung 3 measures 300 ms (> 250) -> stop, keep rung 2.
    const seq = [0, 100, 100, 200, 200, 400, 400, 600, 600, 900, 900, 1200];
    let i = 0;
    const params = await calibrateScrypt({
      targetMs: 250,
      now: () => seq[i++],
    });
    expect(params.n).toBe(CALIBRATION_LADDER[1]);
  });

  it('on a real host returns ladder parameters that verify a hash round-trip', async () => {
    const params = await calibrateScrypt();
    expect(params.r).toBe(SCRYPT_R);
    expect(params.p).toBe(SCRYPT_P);
    expect(CALIBRATION_LADDER).toContain(params.n);
    expect(params.n).toBeGreaterThanOrEqual(CALIBRATION_LADDER[0]!);
    const hashed = await hashPassword('round-trip', params);
    await expect(verifyPassword('round-trip', hashed)).resolves.toBe(true);
  });
});

describe('maxmemFor', () => {
  it('always exceeds the raw scrypt requirement and stays an integer', () => {
    for (const n of CALIBRATION_LADDER) {
      const mem = maxmemFor(n, SCRYPT_R);
      expect(Number.isInteger(mem)).toBe(true);
      expect(mem).toBeGreaterThan(128 * n * SCRYPT_R);
    }
  });
});

describe('defaultParams', () => {
  it('is the calibration floor with the fixed r/p', () => {
    expect(defaultParams()).toEqual({ n: CALIBRATION_LADDER[0], r: SCRYPT_R, p: SCRYPT_P });
  });
});

describe('validatePasswordPolicy', () => {
  it('enforces the minimum length (no composition rules)', () => {
    // The policy minimum is 8 (NIST SP 800-63B); asserted behaviorally so
    // the test documents the contract rather than echoing a constant.
    expect(validatePasswordPolicy('').ok).toBe(false);
    expect(validatePasswordPolicy('x'.repeat(7)).ok).toBe(false);
    expect(validatePasswordPolicy('x'.repeat(8))).toEqual({ ok: true });
    // Composition is deliberately not policed (NIST guidance).
    expect(validatePasswordPolicy('aaaaaaaa')).toEqual({ ok: true });
    expect(validatePasswordPolicy('has spaces and digits 123')).toEqual({ ok: true });
  });

  it('enforces the login API maximum (the shared host/API contract)', () => {
    // The host commands must never install a value the login body schema
    // would reject (F1 review finding 1): the cap is the same constant
    // the schema uses (MAX_ENTRY_LENGTH = 1024).
    expect(validatePasswordPolicy('x'.repeat(1024))).toEqual({ ok: true });
    const tooLong = validatePasswordPolicy('x'.repeat(1025));
    expect(tooLong.ok).toBe(false);
    expect(tooLong.ok === false && tooLong.reason).toMatch(/at most 1024 characters/);
  });

  it('reports a user-actionable reason on failure', () => {
    const result = validatePasswordPolicy('short');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/at least/i);
    }
  });
});
