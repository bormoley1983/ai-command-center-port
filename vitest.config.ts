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
        // Browser code is exercised end-to-end by the Playwright smoke
        // suite (tests/e2e) but not yet instrumented for coverage; adding
        // vitest browser-mode coverage is tracked in docs/backlog.md (V1b)
        // rather than dropped silently.
        'src/client/**/*',
        'src/**/types.ts',
        // Server entry: the module-guarded listen/exit/signal paths only
        // run in a real process. The request hooks and routes it wires up
        // ARE measured (tests/integration/security.test.ts + route tests);
        // the compiled entry itself is exercised by `npm run smoke:dist`
        // (scripts/smoke-dist.mjs) in CI on all three platforms.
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
