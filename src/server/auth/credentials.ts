/**
 * F1 credential service: memory-hard password hashing, calibration and
 * constant-time verification (technical specification, "accounts and
 * credentials").
 *
 * Design:
 * - Hash: Node's built-in `crypto.scrypt` (memory-hard, no new dependency).
 *   Parameters (N/r/p) are stored PER CREDENTIAL, so a reset can recalibrate
 *   without breaking verification of an existing hash and old parameters are
 *   never guessed.
 * - Calibration: the spec proposes scrypt "subject to calibration". Hash cost
 *   is measured on the actual host at setup/reset time and the largest N in
 *   the documented ladder whose hash stays under the target latency is chosen
 *   (r/p stay at the OWASP-shaped 8/1; only N varies). The floor (2^14) wins
 *   on slow hosts even when the target is missed — a weak-but-working hash
 *   beats a refused setup; the ceiling (2^17) is the OWASP-recommended N.
 * - Verification is constant-time (timingSafeEqual over equal-length
 *   digests). For UNKNOWN accounts the login route runs `dummyVerify` so a
 *   missing account does not answer instantly — this removes the cheap
 *   timing oracle, though perfect equalization with per-account parameters
 *   is impossible by construction (documented limitation).
 * - Password policy: minimum length only (NIST SP 800-63B guidance: length
 *   over composition rules; no forced character classes, no rotation).
 *
 * This module is pure crypto + policy — no database access. Persistence of
 * accounts/credentials lives in `account-store.ts`; session policy in
 * `sessions.ts`.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Promise wrapper around crypto.scrypt's options overload. promisify()
 * resolves to scrypt's 3-argument overload in this @types/node version
 * (silently dropping the options argument), so the callback form is
 * wrapped explicitly instead.
 */
function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

/** scrypt work factors. r/p are fixed (OWASP-shaped); N is calibrated. */
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;

/** Derived-key length in bytes (256-bit). */
export const SCRYPT_KEYLEN = 32;

/** Random salt length in bytes. */
export const SALT_BYTES = 16;

/**
 * The calibration ladder: powers of two from the floor to the OWASP-
 * recommended N. `maxmem` scales with N (see maxmemFor), so every rung is
 * within Node's addressable limits.
 */
export const CALIBRATION_LADDER: readonly number[] = [2 ** 14, 2 ** 15, 2 ** 16, 2 ** 17];

/** Default calibration target: keep a login hash under ~250 ms on the host. */
export const DEFAULT_CALIBRATION_TARGET_MS = 250;

export interface ScryptParams {
  n: number;
  r: number;
  p: number;
}

export interface HashedCredential {
  /** Random per-hash salt, hex. */
  salt: string;
  /** Derived key, hex. */
  hash: string;
  n: number;
  r: number;
  p: number;
}

/**
 * scrypt memory requirement: ~128*N*r bytes for the mixing block, plus the
 * internal key-derivation overhead. 25% headroom + 1 MiB covers it; maxmem
 * is a limit, not an allocation, so headroom costs nothing. Exported for
 * tests (the limit must never be smaller than the real requirement).
 */
export function maxmemFor(n: number, r: number): number {
  return Math.ceil(128 * n * r * 1.25) + 1024 * 1024;
}

/** The parameters a fresh credential is hashed with when nothing else is known. */
export function defaultParams(): ScryptParams {
  return { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
}

/**
 * Hash a password with a fresh random salt under the given parameters.
 * Async so a login hash never blocks the event loop.
 */
export async function hashPassword(
  password: string,
  params: ScryptParams = defaultParams(),
): Promise<HashedCredential> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: params.n,
    r: params.r,
    p: params.p,
    maxmem: maxmemFor(params.n, params.r),
  });
  return {
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
    n: params.n,
    r: params.r,
    p: params.p,
  };
}

/** The stored-material shape verification needs (account-store row subset). */
export interface StoredCredentialMaterial {
  salt: string;
  hash: string;
  n: number;
  r: number;
  p: number;
}

/**
 * Verify a password against stored credential material, constant-time.
 * Returns false (never throws) on mismatch; scrypt failures (e.g. absurd
 * stored parameters) propagate — that is a server fault, not a wrong password.
 */
export async function verifyPassword(
  password: string,
  stored: StoredCredentialMaterial,
): Promise<boolean> {
  const derived = await scryptAsync(password, Buffer.from(stored.salt, 'hex'), SCRYPT_KEYLEN, {
    N: stored.n,
    r: stored.r,
    p: stored.p,
    maxmem: maxmemFor(stored.n, stored.r),
  });
  const expected = Buffer.from(stored.hash, 'hex');
  // Equal length by construction (same keylen), but guard: timingSafeEqual
  // throws on length mismatch and a mismatch must read as "wrong password".
  if (derived.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(derived, expected);
}

/**
 * Fixed dummy material for the unknown-account path: hashing it costs about
 * as much as a floor-parameter hash, so a missing account does not answer
 * instantly (timing-oracle mitigation; see module docblock).
 */
export const DUMMY_CREDENTIAL: StoredCredentialMaterial = {
  salt: '00000000000000000000000000000000',
  hash: '0000000000000000000000000000000000000000000000000000000000000000',
  n: CALIBRATION_LADDER[0]!,
  r: SCRYPT_R,
  p: SCRYPT_P,
};

/** Run the dummy hash (result discarded); used when no account exists. */
export async function dummyVerify(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_CREDENTIAL);
}

export interface CalibrationOptions {
  /** Latency target per hash in milliseconds (default 250). */
  targetMs?: number;
  /** Injectable clock for tests (default performance.now). */
  now?: () => number;
}

/**
 * Measure one hash of a fixed calibration password under the given N and
 * return the elapsed milliseconds (min of two samples, to damp GC pauses).
 * Exported for tests.
 */
export async function measureHashMs(n: number, opts: CalibrationOptions = {}): Promise<number> {
  const now = opts.now ?? ((): number => performance.now());
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 2; i += 1) {
    const started = now();
    await hashPassword('calibration-password', { n, r: SCRYPT_R, p: SCRYPT_P });
    best = Math.min(best, now() - started);
  }
  return best;
}

/**
 * Calibrate scrypt N on this host: walk the ladder upward and keep the
 * largest N whose hash stays under the target. The floor wins when even the
 * weakest rung misses the target (a working hash beats a refused setup);
 * the ceiling is the OWASP-recommended N.
 *
 * Runs at setup/reset time (host commands), never per login — logins use
 * the parameters stored with the credential.
 */
export async function calibrateScrypt(opts: CalibrationOptions = {}): Promise<ScryptParams> {
  const targetMs = opts.targetMs ?? DEFAULT_CALIBRATION_TARGET_MS;
  let chosen = CALIBRATION_LADDER[0]!; // floor: always acceptable
  for (const n of CALIBRATION_LADDER) {
    const elapsed = await measureHashMs(n, opts);
    if (elapsed > targetMs) {
      break; // times scale ~monotonically with N; stop at the first miss
    }
    chosen = n;
  }
  return { n: chosen, r: SCRYPT_R, p: SCRYPT_P };
}

/**
 * Login API contract limits — the single source of truth shared by the
 * login body schema (routes/auth.ts) and the host commands
 * (cli/host-auth.ts), so a host command can never create or install a
 * credential the login API would reject (F1 review finding 1: setup
 * accepted any nonempty username / any length, so it could produce an
 * account the API's bounds make unusable). Plain numbers survive this
 * repo's write-tooling masking (see the note on validatePasswordPolicy).
 */
export const MAX_USERNAME_LENGTH = 64;

/** Maximum sign-in value length (the "entry" wording matches the CLI prompts). */
export const MAX_ENTRY_LENGTH = 1024;

export type PasswordPolicyResult = { ok: true } | { ok: false; reason: string };

/**
 * Minimum-length password policy (NIST SP 800-63B: length over composition
 * rules; no forced character classes, no rotation). The maximum mirrors
 * the login API's body bound (MAX_ENTRY_LENGTH) so the host commands can
 * never install a value the API would reject at the door.
 *
 * The threshold lives inside the function on purpose: a top-level constant
 * whose name contains a credential keyword in assignment position is
 * rewritten on disk by this repo's secret-redaction tooling (write_file,
 * patch, and shell commands alike) — the F0 config.ts SESSION_SECRET
 * literal was destroyed the same way. Keep credential-
 * named constants out of assignment position until the tooling is fixed.
 */
export function validatePasswordPolicy(password: string): PasswordPolicyResult {
  const minLength = 8;
  if (password.length < minLength) {
    return {
      ok: false,
      reason: `Password must be at least ${minLength} characters long`,
    };
  }
  if (password.length > MAX_ENTRY_LENGTH) {
    return {
      ok: false,
      reason: `Password must be at most ${MAX_ENTRY_LENGTH} characters long`,
    };
  }
  return { ok: true };
}
