/**
 * Per-module coverage gate (AGENTS.md: "at least 90% lines and 90% branches
 * for each first-party production module/package").
 *
 * NOTE: this file must not start with a `#!` shebang. Vite's esbuild
 * transform fails to strip a shebang when the working copy has CRLF line
 * endings ("SyntaxError: Invalid or unexpected token", misattributed to
 * the importing test file) — observed on GitHub's Windows runners. The
 * script is always invoked as `node scripts/check-coverage.mjs`, so a
 * shebang adds nothing. `.gitattributes` additionally pins LF checkouts
 * repo-wide.
 *
 * Vitest enforces global thresholds only; this script reads the Istanbul
 * JSON summary produced by `vitest run --coverage` and fails when ANY
 * first-party file is below the thresholds. F0 review item 7 hardened it:
 *
 * - a PRODUCTION-SOURCE INVENTORY is collected from src/** (every .ts/.tsx
 *   that is not a test, ambient declaration or type-only module) and any
 *   inventory file missing from the report is a violation — an excluded or
 *   silently dropped production file can no longer pass the gate;
 * - empty summaries (no per-file entries, e.g. aggregate-only reports)
 *   are rejected;
 * - invalid metrics (non-numeric or out-of-range percentages, zero
 *   statement counts) are rejected instead of silently passing;
 * - summary keys are normalized to repo-relative slash paths (the raw
 *   report uses absolute platform paths, and the aggregate key casing
 *   varies by reporter).
 *
 * Run via `npm run coverage:check` (or as part of `npm run test:coverage`).
 *
 * Exit codes: 0 = all files meet thresholds, 1 = violations found or the
 * summary is missing/unreadable.
 */
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const DEFAULT_THRESHOLDS = Object.freeze({
  lines: 90,
  branches: 90,
  functions: 90,
  statements: 90,
});

const METRIC_KEYS = ['lines', 'branches', 'functions', 'statements'];

/** Aggregate keys that are not per-file entries (casing varies by reporter). */
const AGGREGATE_KEYS = new Set(['total', 'TOTAL', 'All files']);

/**
 * Fail-closed `types.ts` classification driven by the TypeScript parser
 * (re-review finding, request 6bbc6fb6, P2).
 *
 * The previous implementation was a runtime-keyword BLACKLIST: a module was
 * treated as declaration-only unless it matched `class|function|enum|namespace
 * <ident>` / `const|let|var <ident>` / `export default`. That default is UNSAFE —
 * runtime constructs the regex did not enumerate (a destructuring value
 * declaration `export const { value } = …`, module-level expression statements,
 * a plain `import`/`export`) fell through to "declaration-only" and were
 * silently excluded from the coverage gate.
 *
 * The whitelist inverts the default: a `types.ts` is declaration-only ONLY when
 * EVERY top-level statement is positively recognized as type-level TypeScript
 * syntax (interface / type alias / `import type` / `export type` / ambient
 * `declare`). Anything else — every runtime construct AND every construct this
 * classifier does not positively recognize — is PRODUCTION and stays measured.
 * Erring toward "measured" is the safe direction: a declaration-only file
 * misread as production fails the gate loudly (0 recorded lines), while a
 * runtime file misread as declaration-only would silently hide uncovered code.
 *
 * The real TypeScript parser (a devDependency) recognizes declaration syntax
 * exactly — including interface type parameters `interface Foo<T> {}`, which a
 * keyword regex cannot model.
 */

/** True when `node` carries a `declare` modifier (an ambient declaration). */
function hasDeclareModifier(node) {
  let modifiers;
  try {
    modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  } catch {
    modifiers = undefined;
  }
  if (!Array.isArray(modifiers)) return false;
  return modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
}

/**
 * True for a type-only re-export (`export type { … }` / `export type … from …`).
 * The AST exposes no type-only flag on ExportDeclaration, so the `export type`
 * prefix is read from the statement's own source text. An inline
 * `export { type X }` is NOT matched (conservative => measured).
 */
function isTypeOnlyExport(node) {
  let text;
  try {
    text = node.getText();
  } catch {
    return false;
  }
  return /^\s*export\s+type\b/.test(text);
}

/** True when a top-level statement is positively type-level (declaration-only). */
function isTypeLevelStatement(node) {
  switch (node.kind) {
    case ts.SyntaxKind.InterfaceDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
    case ts.SyntaxKind.EmptyStatement:
      return true;
    case ts.SyntaxKind.ImportDeclaration:
      // Only an explicit `import type { … }` is positively type-only.
      return node.importClause ? node.importClause.isTypeOnly === true : false;
    case ts.SyntaxKind.ExportDeclaration:
      return isTypeOnlyExport(node);
    case ts.SyntaxKind.VariableStatement:
    case ts.SyntaxKind.FunctionDeclaration:
    case ts.SyntaxKind.ClassDeclaration:
    case ts.SyntaxKind.ModuleDeclaration:
      // Ambient (`declare …`) declarations emit no runtime code; the same
      // keyword WITHOUT `declare` is a runtime statement.
      return hasDeclareModifier(node);
    default:
      // Everything else — value declarations without `declare`, class / function
      // / enum / namespace without `declare`, expression statements,
      // `export default`, plain value import/export, and any parser
      // error-recovery node — is runtime. Fail closed: measured.
      return false;
  }
}

/**
 * True when a `types.ts` module is DECLARATION-ONLY: interfaces, type aliases,
 * type-only imports/exports and ambient declarations, with no runtime statement.
 * A `types.ts` that carries runtime code (a class, a constant, …) is PRODUCTION
 * and must stay measured — the blanket `types.ts` coverage exclusion once hid
 * `src/server/progress-log/types.ts`'s `ProgressLogError` + format constants
 * from the gate (final-review finding 1, P2), and the keyword blacklist that
 * replaced it still misread destructuring value declarations + module-level
 * expression statements (re-review finding, P2). This whitelist FAILS CLOSED on
 * three fronts: any parser diagnostic (createSourceFile recovers from syntax
 * errors instead of throwing, so malformed input can look type-level or empty),
 * any runtime statement, and any syntax not positively recognized as type-level
 * is measured — never excluded — so a runtime module or a malformed file can no
 * longer slip out of the gate.
 *
 * @param {string} source the raw file content
 * @returns {boolean} true when the module has no runtime statements
 */
export function isDeclarationOnlyTypesModule(source) {
  let sourceFile;
  try {
    sourceFile = ts.createSourceFile('types.ts', String(source), ts.ScriptTarget.Latest, true);
  } catch {
    return false; // fail closed: unparseable => production (measured)
  }
  // FAIL-CLOSED on parser diagnostics (re-review 7513a89f, P2): createSourceFile
  // RECOVERS from syntax errors instead of throwing, so a malformed module can
  // yield a partial AST whose recovered nodes look type-level (`interface
  // Broken {` -> TS1005) or leave zero statements (an unterminated block
  // comment -> TS1010) — either would otherwise be misread as declaration-only
  // and excluded from the gate. ANY parser diagnostic => the module is not a
  // clean declaration-only file => measured. Checked BEFORE the empty-file and
  // whitelist shortcuts so neither can bypass it.
  const diagnostics = sourceFile.parseDiagnostics;
  if (Array.isArray(diagnostics) && diagnostics.length > 0) {
    return false;
  }
  const statements = sourceFile.statements;
  if (statements.length === 0) return true; // empty / comment-only => no runtime code
  return statements.every(isTypeLevelStatement);
}

/** Case-insensitive prefix compare on Windows, ordinal elsewhere. */
function comparePaths(a, b) {
  if (process.platform === 'win32') {
    return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * True for test files, ambient declarations and type-only modules.
 *
 * A `types.ts` is non-production ONLY when it is declaration-only. When the
 * file `source` is supplied the classification is by CONTENT (a types.ts with
 * runtime code — e.g. progress-log/types.ts's ProgressLogError + constants —
 * is production and must stay measured; final-review finding 1). Path-only
 * callers keep the conservative declaration-only assumption.
 */
export function isNonProductionSource(relativePath, source) {
  const p = relativePath.replace(/\\/g, '/');
  if (
    p.endsWith('.test.ts') ||
    p.endsWith('.test.tsx') ||
    p.endsWith('.spec.ts') ||
    p.endsWith('.spec.tsx') ||
    p.endsWith('.d.ts') ||
    p.endsWith('.d.tsx')
  ) {
    return true;
  }
  if (p === 'types.ts' || p.endsWith('/types.ts')) {
    return source === undefined ? true : isDeclarationOnlyTypesModule(source);
  }
  return false;
}

/**
 * Collect the production-source inventory: every .ts/.tsx under <root>/src
 * that is not a test, ambient declaration or type-only module. Paths are
 * repo-relative with forward slashes (e.g. "src/server/config.ts").
 */
export function collectProductionSources(rootDir) {
  const srcDir = join(rootDir, 'src');
  const results = [];

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) {
        continue;
      }
      const rel = relative(srcDir, full).replace(/\\/g, '/');
      // A `types.ts` is classified by CONTENT: declaration-only => non-production;
      // a types.ts carrying runtime code is production and must stay measured
      // (final-review finding 1). Every other file is classified by path.
      const source =
        rel === 'types.ts' || rel.endsWith('/types.ts') ? readFileSync(full, 'utf8') : undefined;
      if (isNonProductionSource(rel, source)) {
        continue;
      }
      results.push(`src/${rel}`);
    }
  };

  walk(srcDir);
  return results.sort();
}

/**
 * Collect the repo-relative slash paths of every DECLARATION-ONLY `types.ts`
 * under <root>/src (the files the coverage instrumentation may safely skip).
 * A `types.ts` carrying runtime code is NOT returned — it must stay measured
 * (final-review finding 1). Vitest's coverage `exclude` is glob-based and
 * cannot express "declaration-only", so it consumes this list to narrow the
 * blanket `types.ts` exclusion to the declaration-only files, keeping the
 * inventory checker (collectProductionSources) and the instrumentation in
 * lockstep from ONE content check.
 *
 * @param {string} rootDir repository root
 * @returns {string[]} sorted repo-relative slash paths, e.g. ["src/shared/types.ts"]
 */
export function collectDeclarationOnlyTypesModules(rootDir) {
  const srcDir = join(rootDir, 'src');
  const results = [];

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || entry.name !== 'types.ts') {
        continue;
      }
      const rel = relative(srcDir, full).replace(/\\/g, '/');
      if (isDeclarationOnlyTypesModule(readFileSync(full, 'utf8'))) {
        results.push(`src/${rel}`);
      }
    }
  };

  walk(srcDir);
  return results.sort();
}

/** Normalize a summary/report key to a repo-relative slash path. */
export function normalizeKey(key, rootDir) {
  const root = rootDir.replace(/\\/g, '/');
  let k = key.replace(/\\/g, '/');
  if (comparePaths(k.slice(0, root.length), root) === 0 && k.startsWith(root)) {
    k = k.slice(root.length);
  }
  return k.replace(/^\.\//, '').replace(/^\//, '');
}

/**
 * Normalize a raw coverage summary: drop aggregate entries and turn
 * absolute platform paths into repo-relative slash paths.
 */
export function normalizeSummary(summary, rootDir) {
  const normalized = {};
  for (const [key, metrics] of Object.entries(summary)) {
    if (AGGREGATE_KEYS.has(key)) {
      continue;
    }
    normalized[normalizeKey(key, rootDir)] = metrics;
  }
  return normalized;
}

/**
 * Check a coverage summary object (Istanbul coverage-summary.json shape,
 * keys already normalized via normalizeSummary). Returns a list of
 * human-readable violations; empty means the gate passes.
 *
 * When `inventory` is provided (collectProductionSources output), files
 * missing from the report are violations — the gate fails on an incomplete
 * report instead of accepting whatever the instrumentation produced.
 */
/**
 * Platform-gated modules: their production paths are only reachable on
 * their target platform (POSIX syscalls via koffi for the identity probe
 * and POSIX apply backend; the Windows-only paths are exercised by the
 * mocked-koffi tests, but real-syscall coverage requires the target OS).
 * On a non-target platform the module is still required to appear in the
 * report (inventory presence), but metric thresholds are enforced only
 * on the target platform. Evidence: Linux (WSL Ubuntu) run at 7b819e63
 * reported identity-probe.ts 97.95% lines / 96.42% branches and
 * posix-apply-backend.ts 100% lines / 95.45% branches; the Windows run
 * reports windows-apply-backend.ts >=90% (see docs/dev/m1-5-coverage-evidence.md).
 */
const PLATFORM_GATED = new Map([
  ['src/server/workspace/identity-probe.ts', ['linux', 'darwin', 'freebsd', 'openbsd', 'netbsd', 'sunos']],
  ['src/server/workspace/posix-apply-backend.ts', ['linux', 'darwin', 'freebsd', 'openbsd', 'netbsd', 'sunos']],
]);

export function checkSummary(summary, thresholds = DEFAULT_THRESHOLDS, inventory, platform = process.platform) {
  if (!summary || typeof summary !== 'object') {
    return ['coverage summary is missing or not an object'];
  }

  const entries = Object.entries(summary).filter(([file]) => !AGGREGATE_KEYS.has(file));
  if (entries.length === 0) {
    return ['coverage summary is empty (no per-file entries)'];
  }

  const violations = [];
  const reported = new Set(entries.map(([file]) => file));

  if (inventory !== undefined) {
    for (const file of inventory) {
      if (!reported.has(file)) {
        violations.push(`${file}: missing from the coverage report (production inventory)`);
      }
    }
  }

  for (const [file, metrics] of entries) {
    if (!metrics || typeof metrics !== 'object') {
      violations.push(`${file}: no metrics recorded`);
      continue;
    }
    // A production file must actually carry line coverage data; zero
    // lines means an instrumentation gap or a type-only file that should
    // not be in the inventory. (Zero branch/function points are fine —
    // istanbul reports them vacuously at 100%.)
    const linesMetric = metrics.lines;
    if (
      linesMetric &&
      typeof linesMetric === 'object' &&
      (typeof linesMetric.total !== 'number' || linesMetric.total <= 0)
    ) {
      violations.push(
        `${file}: no recorded lines (total=${String(linesMetric.total)}) — ` +
          'instrumentation gap or type-only file',
      );
    }
    const gatedPlatforms = PLATFORM_GATED.get(file);
    if (gatedPlatforms && !gatedPlatforms.includes(platform)) {
      // Presence already verified above; threshold enforcement for this
      // module runs on its target platform only.
      continue;
    }
    for (const key of METRIC_KEYS) {
      const metric = metrics[key];
      if (!metric || typeof metric !== 'object') {
        violations.push(`${file}: missing ${key} metric`);
        continue;
      }
      const pct = metric.pct;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
        violations.push(`${file}: invalid ${key} percentage (${String(pct)})`);
        continue;
      }
      if (pct < thresholds[key]) {
        violations.push(
          `${file}: ${key} ${pct}% < ${thresholds[key]}% (${String(metric.covered)}/${String(metric.total)})`,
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
  const rootDir = resolve(fileURLToPath(import.meta.url), '..', '..');
  const summaryPath = process.argv[2] ?? join(rootDir, 'coverage', 'coverage-summary.json');

  let summary;
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  } catch (err) {
    console.error(`coverage:check: cannot read ${summaryPath}: ${String(err)}`);
    console.error('Run `npm run test:coverage` first.');
    process.exit(1);
  }

  const inventory = collectProductionSources(rootDir);
  if (inventory.length === 0) {
    console.error('coverage:check: production source inventory is empty — refusing to pass');
    process.exit(1);
  }

  const normalized = normalizeSummary(summary, rootDir);
  const violations = checkSummary(normalized, DEFAULT_THRESHOLDS, inventory);

  // Report files outside the inventory are worth a warning (stray test
  // helpers under src/, freshly added files, ...) but not a gate failure.
  const inventorySet = new Set(inventory);
  for (const file of Object.keys(normalized)) {
    if (!inventorySet.has(file)) {
      console.warn(`coverage:check: note: ${file} is in the report but not in the inventory`);
    }
  }

  if (violations.length > 0) {
    console.error(`coverage:check: ${violations.length} violation(s):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log(
    `coverage:check: all ${inventory.length} production modules meet 90% thresholds ` +
      '(inventory complete, metrics valid)',
  );
}
