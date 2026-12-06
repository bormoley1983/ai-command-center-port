/**
 * Shared E2E paths (F1).
 *
 * The browser specs run against a server started by Playwright's
 * webServer with DB_PATH pointing at a PER-RUN throwaway database. The
 * account the specs sign in with is provisioned by global-setup.ts
 * through the production command core, concurrently with the running
 * server (SQLite WAL multi-process — the same serialization the host
 * CLI relies on).
 *
 * Why per-run: Playwright starts the webServer BEFORE globalSetup, so
 * the server may already hold the database open — a shared fixed path
 * can neither be deleted (Windows: open files are locked) nor be
 * trusted fresh (a previous run's account would survive). The config
 * generates the directory at load time and exports it via
 * ACC_E2E_DIR; globalSetup and the spec workers (child processes
 * inheriting the runner's environment) read the same value. The
 * fallback keeps direct use of these modules working outside Playwright.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Per-run directory holding the E2E service database + account file. */
export const E2E_DIR =
  process.env.ACC_E2E_DIR ?? join(tmpdir(), `acc-playwright-e2e-${process.pid}-${Date.now()}`);

/** The service database the E2E webServer runs against. */
export const E2E_DB_PATH = join(E2E_DIR, 'service.db');

/** JSON file ({ username, phrase }) shared between setup and specs. */
export const E2E_ACCOUNT_FILE = join(E2E_DIR, 'account.json');

/** The provisioned account's username (the value is generated at runtime). */
export const E2E_USERNAME = 'e2e-owner';
