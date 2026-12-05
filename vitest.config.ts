import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  esbuild: {
    // Node 26 targets; avoids "Unrecognized target environment ES2024" from
    // older esbuild versions bundled with the test runner.
    target: 'esnext',
  },
  test: {
    globals: true,
    environment: 'node',
    // Playwright specs live in tests/e2e and run under `npm run test:e2e`;
    // keep them out of the vitest run.
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Instrument every production source file, including ones no test
      // imports yet (F0 review item 7): unimported files surface in the
      // report at 0% and fail the per-module gate instead of hiding.
      all: true,
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.spec.ts',
        // Browser code is exercised end-to-end by the Playwright smoke
        // suite (tests/e2e) but not yet instrumented for coverage; adding
        // vitest browser-mode coverage is tracked in docs/backlog.md (V1b)
        // rather than dropped silently.
        'src/client/**/*',
        'src/**/types.ts',
        // The server entry IS measured (F0 review item 7): startup,
        // shutdown and main-module detection are testable injected code
        // (tests/integration/server-entry.test.ts); the only unmeasured
        // statement is the isMainModule() guard body, which runs
        // exclusively in a real process and is exercised by
        // `npm run smoke:dist` in CI on all three platforms.
      ],
      thresholds: {
        lines: 90,
        branches: 90,
        functions: 90,
        statements: 90,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'src'),
      '@shared': path.resolve(rootDir, 'src/shared'),
    },
  },
});
