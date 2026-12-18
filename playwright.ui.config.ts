import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/ui',
  testMatch: '**/*.browser.ts',
  outputDir: process.env.UI_CAPTURE_DIR ?? '.agent-work/ui-baseline',
  snapshotPathTemplate:
    '{testDir}/../../.agent-work/ui-comparison-snapshots/{testFilePath}/{testName}/{arg}{ext}',
  workers: 1,
  reporter: 'line',
  use: {
    browserName: 'chromium',
    baseURL: 'http://127.0.0.1:5195',
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  },
  webServer: {
    command: 'npm run dev:client -- --host 127.0.0.1 --port 5195 --strictPort',
    url: 'http://127.0.0.1:5195',
    reuseExistingServer: false,
  },
});
