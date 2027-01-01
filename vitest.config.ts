import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { collectDeclarationOnlyTypesModules } from './scripts/check-coverage.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Final-review finding 1 (P2): narrow the blanket `types.ts` coverage
// exclusion to DECLARATION-ONLY types modules. A `types.ts` carrying runtime
// code (e.g. src/server/progress-log/types.ts's ProgressLogError + format
// constants) must stay instrumented + measured. The list comes from the SAME
// content check the per-module inventory gate uses (collectProductionSources),
// so instrumentation and the gate cannot drift apart.
const declarationOnlyTypesModules = collectDeclarationOnlyTypesModules(rootDir);

export default defineConfig({
  esbuild: {
    // Node 26 targets; avoids "Unrecognized target environment ES2024" from
    // older esbuild versions bundled with the test runner.
    target: 'esnext',
  },
  test: {
    globals: true,
    environment: 'node',
    // Windows runners (shared CI) time out unrelated tests at the 5s
    // default when default worker fan-out runs under v8 coverage; cap
    // workers there only (a --maxWorkers=2 full run passes completely).
    // Other platforms keep vitest defaults.
    ...(process.platform === 'win32' ? { maxWorkers: 2 } : {}),
    // jsdom cookie support requires a real http origin (the default
    // about:blank origin silently drops document.cookie writes); the
    // client auth tests read the CSRF cookie through document.cookie.
    environmentOptions: {
      jsdom: { url: 'http://localhost/' },
    },
    // Playwright specs live in tests/e2e (main suite) and tests/e2e-dev
    // (dev-mode check, playwright.dev.config.ts); they run under
    // `npm run test:e2e` / `npm run test:e2e:dev` — keep them out of the
    // vitest run. The node_modules pattern must match at ANY depth
    // (`**/`): a root-level-only pattern leaks nested node_modules (e.g.
    // an agent-work directory's own project dependencies) into test
    // discovery. `.agent-work/` is the gitignored agent workdir — it is
    // never project code.
    exclude: [
      'tests/e2e/**',
      'tests/e2e-dev/**',
      '**/node_modules/**',
      '**/dist/**',
      '.agent-work/**',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Instrument every production source file, including ones no test
      // imports yet (F0 review item 7): unimported files surface in the
      // report at 0% and fail the per-module gate instead of hiding.
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/**/*.spec.ts',
        'src/**/*.spec.tsx',
        // Ambient declarations carry no runtime statements.
        'src/client/vite-env.d.ts',
        // Declaration-only types modules ONLY (not every types.ts): a types.ts
        // with runtime code stays measured (final-review finding 1).
        ...declarationOnlyTypesModules,
        // The server entry IS measured (F0 review item 7): startup,
        // shutdown and main-module detection are testable injected code
        // (tests/integration/server-entry.test.ts); the only unmeasured
        // statement is the isMainModule() guard body, which runs
        // exclusively in a real process and is exercised by
        // `npm run smoke:dist` in CI on all three platforms.
        // The client IS measured too (F0 review item 7): component tests
        // in tests/unit/client-app.test.tsx (jsdom) cover the shell and
        // bootstrap; the built-client delivery path stays covered by the
        // Playwright e2e suite and smoke:dist.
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
