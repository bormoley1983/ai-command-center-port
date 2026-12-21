import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config.js';

// Dedicated configuration for the provider-backed lifecycle evidence
// spec (tests/e2e/provider-lifecycle.spec.ts). Loading this config in
// its own process generates its own per-run E2E database directory
// (tests/e2e/paths.ts), isolating the provider settings the spec
// writes from the regular suite. The main playwright.config.ts
// excludes this file via testIgnore, so an unfiltered `npm run e2e`
// can never run it alongside runs.spec.
//
// Run: ACC_E2E_PROVIDER_LIFECYCLE=1 npx playwright test --config=playwright.provider-lifecycle.config.ts
export default defineConfig({
  ...base,
  globalSetup: './tests/e2e/provider-lifecycle-global-setup.ts',
  // No globalTeardown: setup returns a cleanup callback holding the
  // forwarder ChildProcess handle (see provider-lifecycle-global-setup.ts).
  testDir: './tests/e2e',
  testMatch: ['**/provider-lifecycle.spec.ts'],
  testIgnore: [],
  workers: 1,
  fullyParallel: false,
  reporter: 'line',
  use: {
    ...base.use,
    ...devices['Desktop Chrome'],
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
