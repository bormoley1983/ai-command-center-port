/**
 * `npm run test:coverage`: run the vitest suite with coverage, then
 * ALWAYS run the per-module gate (`scripts/check-coverage.mjs`) — even
 * when vitest exits non-zero. Previously the two were chained with
 * `&&`, so a single failing test short-circuited the gate and its
 * diagnostics (e.g. which modules dropped below 90%, or a deliberately
 * unimported fixture in the coverage-gate-verification job) never
 * reached the log. The process still exits non-zero if either step
 * fails; the gate is diagnostic, not a substitute for passing tests.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');

// Invoke vitest's CLI entry through Node directly: spawning `npm.cmd` /
// `.bin` shims without a shell fails with EINVAL on Windows.
const vitest = spawnSync(
  process.execPath,
  [join(rootDir, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--coverage'],
  { cwd: rootDir, stdio: 'inherit' },
);
const gate = spawnSync(process.execPath, [join(rootDir, 'scripts', 'check-coverage.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

process.exit(vitest.status !== 0 ? (vitest.status ?? 1) : (gate.status ?? 1));
