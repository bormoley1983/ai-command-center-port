/**
 * Global setup for the dedicated provider-lifecycle config.
 *
 * Runs the base E2E account provisioning, then — when
 * ACC_E2E_PROVIDER_FORWARDER=1 — starts the DEV-ONLY loopback
 * forwarder (scripts/provider-forwarder.mjs) and points
 * ACC_E2E_PROVIDER_ENDPOINT at it, so the spec configures the
 * production endpoint validator with a loopback URL while the real
 * provider sits on a private LAN. The forwarder is stopped by
 * globalTeardown. Never used by the regular suite.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import baseSetup from './global-setup.js';
import { E2E_ACCOUNT_FILE } from './paths.js';

let forwarder: ChildProcess | undefined;

export default async function providerLifecycleGlobalSetup(): Promise<void> {
  // Playwright may invoke global setup more than once if the webServer
  // needs a second start; the base setup provisions the account once.
  // If a prior invocation already wrote the sign-in file, skip.
  if (!existsSync(E2E_ACCOUNT_FILE)) {
    await baseSetup();
  }
  if (process.env.ACC_E2E_PROVIDER_FORWARDER !== '1') {
    return;
  }
  // A fixed port collides with a forwarder left over from a prior
  // run whose teardown never executed; pick a fresh port per run
  // unless the operator pins one explicitly.
  const port =
    process.env.ACC_E2E_FORWARDER_PORT ?? String(20000 + Math.floor(Math.random() * 20000));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const forwarderPath = join(scriptDir, '..', '..', 'scripts', 'provider-forwarder.mjs');
  forwarder = spawn(process.execPath, [forwarderPath, '--port', port], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: process.env,
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('provider forwarder did not become ready')),
      30_000,
    );
    forwarder?.stdout?.on('data', (chunk: Buffer) => {
      if (String(chunk).includes(`FORWARDER_READY ${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    forwarder?.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await ready;
  process.env.ACC_E2E_PROVIDER_ENDPOINT = `http://127.0.0.1:${port}`;
}

export async function globalTeardown(): Promise<void> {
  if (forwarder !== undefined) {
    forwarder.kill();
    forwarder = undefined;
  }
  // Match the base config: best-effort removal of the per-run dir.
  const { rmSync } = await import('node:fs');
  const { E2E_DIR } = await import('./paths.js');
  try {
    rmSync(E2E_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Best effort; per-run temp directories are unique and harmless.
  }
}
