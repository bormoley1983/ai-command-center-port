/**
 * E2E global teardown (F1): best-effort removal of the per-run
 * throwaway directory. Runs after the tests; the webServer may or may
 * not still hold the database at this point (Windows locks open
 * files), so failures are tolerated — the directory lives under the OS
 * temp dir and is unique per run, so leftovers cannot poison a later
 * run.
 */
import { rmSync } from 'node:fs';
import { E2E_DIR } from './paths.js';

export default async function globalTeardown(): Promise<void> {
  try {
    rmSync(E2E_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Best effort: leftover per-run temp directories are harmless.
  }
}
