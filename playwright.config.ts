import { defineConfig, devices } from '@playwright/test';
import { E2E_DB_PATH, E2E_DIR } from './tests/e2e/paths.js';

// Export the per-run throwaway directory to globalSetup and the spec
// workers (child processes inherit the runner's environment at spawn).
// Playwright starts the webServer BEFORE globalSetup, so the server may
// already hold the database open when setup provisions the account —
// a unique per-run directory keeps every run isolated and fresh.
process.env.ACC_E2E_DIR = E2E_DIR;

export default defineConfig({
  testDir: './tests/e2e',
  // The provider-backed lifecycle spec writes provider settings on the
  // shared per-run E2E database and would break runs.spec's
  // unconfigured-provider assertion. It is excluded from this suite
  // and runs only under playwright.provider-lifecycle.config.ts.
  testIgnore: [
    '**/provider-lifecycle.spec.ts',
    '**/p03-release.spec.ts',
    '**/p04-outage.spec.ts',
  ],
  // Provisions the account the specs sign in with (F1 / M0-01 browser
  // story); teardown removes the per-run directory best-effort.
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      // macOS WebKit defaults to text-controls-only tabbing, so Tab
      // never reaches buttons (microsoft/playwright#42180; Playwright
      // 1.65.2 and 1.66.0 lack the fix). A launch arg is rejected by
      // the WebKit driver, so full keyboard access is enabled only via
      // the org.webkit.Playwright default set by the CI macOS job
      // (microsoft/playwright#41808) before the E2E run.
      use: { ...devices['Desktop Safari'] },
    },
  ],
  webServer: {
    // F0 review item 10: E2E verifies the COMPILED same-origin path —
    // build (no-op if current) then run dist/server via npm start, the
    // way production does. A checkout without dist/ is therefore enough
    // to run the E2E suite end to end.
    //
    // F1: the server runs against the throwaway database global-setup
    // provisioned (DB_PATH is merged into the command environment), so
    // the suite never touches ./data/dev.sqlite.
    //
    // F1 review finding 6: NEVER reuse an app already listening on the
    // port. globalSetup provisions the account in THIS run's throwaway
    // database — a reused server would point the browser at a different
    // database (missing account, or worse, someone else's data). Fail
    // loudly instead: free the port, or run the suite elsewhere.
    command: 'npm run build && npm start',
    url: 'http://localhost:3000',
    reuseExistingServer: false,
    timeout: 120 * 1000,
    env: { DB_PATH: E2E_DB_PATH },
  },
});
