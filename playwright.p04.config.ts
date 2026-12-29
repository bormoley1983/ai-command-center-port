import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config.js';

// Dedicated P04 reviewer-outage browser-evidence config: the spec
// writes provider settings (revision 0) and drifts
// reviewer_alternatives_json on the per-run DB, so it runs only as
// the sole spec of its invocation. The main config ignores this spec
// (see playwright.config.ts testIgnore).
// Run: npx playwright test --config playwright.p04.config.ts
export default defineConfig({
  ...base,
  testDir: './tests/e2e',
  testMatch: ['**/p04-outage.spec.ts'],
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
