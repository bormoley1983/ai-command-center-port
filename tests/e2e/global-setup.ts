/**
 * E2E global setup (F1 / M0-01 browser story).
 *
 * Provisions the local account the browser specs sign in with, through
 * the SAME production command core the host CLI uses (runAccountSetup),
 * against the throwaway database the webServer was started with
 * (DB_PATH -> tests/e2e/paths.ts).
 *
 * NOTE: Playwright starts the webServer before globalSetup, so the
 * server may already have the database open. Nothing here deletes it —
 * the account is written through a second connection, serialized by the
 * SQLite writer lock exactly like the host CLI running against a live
 * service. The per-run directory (paths.ts) guarantees freshness.
 *
 * The sign-in value is generated at runtime (randomBytes) and shared
 * with the specs through a small JSON file next to the database — it is
 * never stored in the repository. Calibration uses the floor parameters
 * so setup stays fast.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { E2E_ACCOUNT_FILE, E2E_DB_PATH, E2E_DIR, E2E_USERNAME } from './paths.js';
import { runAccountSetup } from '../../src/server/cli/host-auth.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type ScryptParams,
} from '../../src/server/auth/credentials.js';

const FLOOR_PARAMS: ScryptParams = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };

export default async function globalSetup(): Promise<void> {
  // The webServer usually created the directory already; recursive
  // mkdir is a no-op when it exists.
  mkdirSync(E2E_DIR, { recursive: true });

  const entryValue = randomBytes(16).toString('hex');
  const code = await runAccountSetup({
    dbPath: E2E_DB_PATH,
    readLine: async (): Promise<string> => E2E_USERNAME,
    readHidden: async (): Promise<string> => entryValue,
    calibrate: async (): Promise<ScryptParams> => FLOOR_PARAMS,
    write: (): void => {},
    writeError: (): void => {},
  });
  if (code !== 0) {
    throw new Error(`E2E account provisioning failed (exit code ${code}).`);
  }

  writeFileSync(
    E2E_ACCOUNT_FILE,
    JSON.stringify({ username: E2E_USERNAME, phrase: entryValue }),
    'utf8',
  );
}
