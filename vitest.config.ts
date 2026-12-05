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
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.spec.ts',
        'src/client/**/*',
        'src/**/types.ts',
        // Server entry bootstrap: module-guarded listen/exit path exercised
        // by smoke tests, not unit tests. Documented per AGENTS.md exclusion
        // rules; every other module is measured, including index.ts barrels
        // that contain real behavior (e.g. src/server/capabilities/index.ts).
        'src/server/index.ts',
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