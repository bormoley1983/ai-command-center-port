/**
 * Global setup for the dedicated provider-lifecycle config.
 *
 * Runs the base E2E account provisioning, then — when
 * ACC_E2E_PROVIDER_FORWARDER=1 — starts the DEV-ONLY loopback
 * forwarder (scripts/provider-forwarder.mjs) and points
 * ACC_E2E_PROVIDER_ENDPOINT at it, so the spec configures the
 * production endpoint validator with a loopback URL while the real
 * provider sits on a private LAN. The forwarder is stopped by the
 * cleanup callback this setup returns (Playwright invokes it after
 * the run, in the same process that holds the ChildProcess handle —
 * no raw-PID signaling by a separate teardown module, so a reused
 * PID can never terminate an unrelated process). Never used by the
 * regular suite.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import baseSetup from './global-setup.js';
import { E2E_ACCOUNT_FILE } from './paths.js';

export default async function providerLifecycleGlobalSetup(): Promise<
  (() => Promise<void>) | void
> {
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
  const forwarder: ChildProcess = spawn(process.execPath, [forwarderPath, '--port', port], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: process.env,
  });
  const stopForwarder = async (): Promise<void> => {
    if (forwarder.exitCode === null && forwarder.signalCode === null) {
      forwarder.kill();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        forwarder.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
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
  try {
    await ready;
  } catch (error) {
    // Setup failed after spawn: stop the child via its handle.
    await stopForwarder();
    throw error;
  }
  process.env.ACC_E2E_PROVIDER_ENDPOINT = `http://127.0.0.1:${port}`;
  return stopForwarder;
}
