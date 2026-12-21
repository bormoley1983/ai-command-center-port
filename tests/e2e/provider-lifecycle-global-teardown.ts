/**
 * Global teardown for the dedicated provider-lifecycle config.
 *
 * Separate module from global setup on purpose: Playwright loads the
 * default export of the teardown file, so teardown must stop the
 * forwarder via the PID file the setup wrote, not via shared
 * in-memory state.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR } from './paths.js';

export default async function providerLifecycleGlobalTeardown(): Promise<void> {
  const pidFile = join(E2E_DIR, 'forwarder.pid');
  if (existsSync(pidFile)) {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(pid);
      }
    } catch {
      // Best effort: the PID may already have exited.
    }
  }
  try {
    rmSync(E2E_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Best effort; per-run temp directories are unique and harmless.
  }
}
