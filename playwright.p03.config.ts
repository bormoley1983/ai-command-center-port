import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config.js';

// Dedicated P03 browser-evidence config (attempt-2 finding 6): writes
// provider settings on the per-run DB, so it runs only as the sole spec
// of its invocation with ACC_E2E_P03=1. The main config ignores this
// spec (see playwright.config.ts testIgnore).
// Run: ACC_E2E_P03=1 npx playwright test --config=playwright.p03.config.ts
export default defineConfig({
  ...base,
  testDir: './tests/e2e',
  testMatch: ['**/p03-release.spec.ts'],
  testIgnore: [],
  workers: 1,
  fullyParallel: false,
  reporter: 'line',
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
