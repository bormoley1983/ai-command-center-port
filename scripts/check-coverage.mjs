/**
 * Per-module coverage gate (AGENTS.md: "at least 90% lines and 90% branches
 * for each first-party production module/package").
 *
 * NOTE: this file must not start with a `#!` shebang. Vite's esbuild
 * transform fails to strip a shebang when the working copy has CRLF line
 * endings ("SyntaxError: Invalid or unexpected token", misattributed to the
 * importing test file) — observed on GitHub's Windows runners. The script is
 * always invoked as `node scripts/check-coverage.mjs`, so a shebang adds
 * nothing. `.gitattributes` additionally pins LF checkouts repo-wide.
 *
 * Vitest enforces global thresholds only; this script reads the Istanbul
 * JSON summary produced by `vitest run --coverage` and fails when ANY
 * first-party file is below the thresholds. Run via `npm run coverage:check`
 * (or as part of `npm run test:coverage`).
 *
 * Exit codes: 0 = all files meet thresholds, 1 = violations found or the
 * summary is missing/unreadable.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_THRESHOLDS = Object.freeze({
  lines: 90,
  branches: 90,
  functions: 90,
  statements: 90,
});

const METRIC_KEYS = ['lines', 'branches', 'functions', 'statements'];

/**
 * Check a coverage summary object (Istanbul coverage-summary.json shape).
 * Returns a list of human-readable violations; empty means the gate passes.
 * The 'TOTAL' aggregate entry is skipped: per-file checks are stricter and
 * global thresholds are enforced separately by vitest.
 */
export function checkSummary(summary, thresholds = DEFAULT_THRESHOLDS) {
  if (!summary || typeof summary !== 'object') {
    return ['coverage summary is missing or not an object'];
  }
  const violations = [];
  for (const [file, metrics] of Object.entries(summary)) {
    if (file === 'TOTAL' || file === 'All files') {
      continue;
    }
    if (!metrics || typeof metrics !== 'object') {
      violations.push(`${file}: no metrics recorded`);
      continue;
    }
    for (const key of METRIC_KEYS) {
      const metric = metrics[key];
      if (!metric || typeof metric.pct !== 'number') {
        violations.push(`${file}: missing ${key} metric`);
        continue;
      }
      if (metric.pct < thresholds[key]) {
        violations.push(
          `${file}: ${key} ${metric.pct}% < ${thresholds[key]}% ` +
            `(${metric.covered}/${metric.total})`,
        );
      }
    }
  }
  return violations;
}

function isMainModule() {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync.native(argv1) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const summaryPath = process.argv[2] ?? 'coverage/coverage-summary.json';
  let summary;
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  } catch (err) {
    console.error(`coverage:check: cannot read ${summaryPath}: ${String(err)}`);
    console.error('Run `npm run test:coverage` first.');
    process.exit(1);
  }
  const violations = checkSummary(summary);
  if (violations.length > 0) {
    console.error(`coverage:check: ${violations.length} per-module violation(s):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log('coverage:check: all first-party modules meet 90% thresholds');
}
