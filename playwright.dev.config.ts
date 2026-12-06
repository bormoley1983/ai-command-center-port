/**
 * Playwright config for the DEV-mode browser check (F1 review finding
 * 3): sign-in through `npm run dev:client` — the Vite dev server on
 * :5173 proxying /api to the backend.
 *
 * Before the fix the proxy rewrote Host (changeOrigin: true) while the
 * browser's Origin stayed http://localhost:5173, so the backend's
 * origin guard refused the login POST with 403 invalid_origin and the
 * dev flow could not sign in at all. This check runs the real browser
 * through the real dev server; the proxy contract itself is pinned by
 * tests/unit/vite-config.test.ts and tests/integration/security.test.ts.
 *
 * Same isolation rules as the main config (per-run throwaway database,
 * dedicated listeners — finding 6): both servers must belong to THIS
 * run, so nothing is reused.
 */
import { defineConfig, devices } from '@playwright/test';
import { E2E_DB_PATH, E2E_DIR } from './tests/e2e/paths.js';

// Same per-run directory contract as playwright.config.ts: export the
// throwaway directory to globalSetup and the spec workers (child
// processes inherit the runner's environment at spawn).
process.env.ACC_E2E_DIR = E2E_DIR;

export default defineConfig({
  testDir: './tests/e2e-dev',
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'html',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [
    {
      // Chromium only: the check is about the proxy/guard contract,
      // not browser rendering (the main suite covers all three).
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      // Backend: the compiled server against this run's throwaway
      // database (the same DB globalSetup provisions the account in).
      command: 'npm run build && npm start',
      url: 'http://localhost:3000',
      reuseExistingServer: false,
      timeout: 120 * 1000,
      env: { DB_PATH: E2E_DB_PATH },
    },
    {
      // The Vite dev server — the entry point under test.
      command: 'npm run dev:client',
      url: 'http://localhost:5173',
      reuseExistingServer: false,
      timeout: 90 * 1000,
    },
  ],
});
