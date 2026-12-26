/**
 * Per-module coverage gate tests (F0 bootstrap; hardened for F0 review
 * item 7).
 *
 * The development plan requires CI to "prove it fails for uncovered
 * production code and a module below the threshold". These tests feed the
 * gate synthetic summaries and prove it catches every violation class —
 * including the item-7 classes: empty/aggregate-only reports, missing
 * inventory files and invalid metrics. The REAL pipeline (actual
 * instrumented run with deliberate fixtures) is proven end-to-end by the
 * CI "Coverage gate verification" job.
 */
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  checkSummary,
  collectDeclarationOnlyTypesModules,
  collectProductionSources,
  isNonProductionSource,
  normalizeKey,
  normalizeSummary,
  DEFAULT_THRESHOLDS,
} from '../../scripts/check-coverage.mjs';

interface MetricStub {
  pct: number;
  covered: number;
  total: number;
}

interface FileStub {
  lines: MetricStub;
  branches: MetricStub;
  functions: MetricStub;
  statements: MetricStub;
}

function fileMetrics(
  lines: number,
  branches: number,
  functions = 100,
  statements = lines,
): FileStub {
  return {
    lines: { pct: lines, covered: Math.round(lines), total: 100 },
    branches: { pct: branches, covered: Math.round(branches), total: 100 },
    functions: { pct: functions, covered: functions, total: 100 },
    statements: { pct: statements, covered: Math.round(statements), total: 100 },
  };
}

describe('checkSummary platform gating', () => {
  const lowPosix = {
    lines: { pct: 40, covered: 20, total: 49 },
    branches: { pct: 30, covered: 8, total: 28 },
    functions: { pct: 33, covered: 2, total: 6 },
    statements: { pct: 34, covered: 21, total: 61 },
  };
  it('does not enforce POSIX module thresholds on win32 but still requires presence', () => {
    expect(
      checkSummary(
        { 'src/server/workspace/identity-probe.ts': lowPosix },
        DEFAULT_THRESHOLDS,
        undefined,
        'win32',
      ),
    ).toEqual([]);
    expect(
      checkSummary(
        { 'src/server/index.ts': fileMetrics(100, 100, 100, 100) },
        DEFAULT_THRESHOLDS,
        ['src/server/workspace/identity-probe.ts'],
        'win32',
      ),
    ).toContain(
      'src/server/workspace/identity-probe.ts: missing from the coverage report (production inventory)',
    );
  });
  it('enforces POSIX module thresholds on linux', () => {
    const v = checkSummary(
      { 'src/server/workspace/identity-probe.ts': lowPosix },
      DEFAULT_THRESHOLDS,
      undefined,
      'linux',
    );
    expect(v.length).toBeGreaterThanOrEqual(3);
    expect(v.some((x) => x.includes('identity-probe.ts: lines'))).toBe(true);
  });
});

describe('checkSummary', () => {
  it('passes a summary where every file meets thresholds', () => {
    const violations = checkSummary({
      'src/server/a.ts': fileMetrics(95, 92),
      'src/server/b.ts': fileMetrics(100, 100),
      TOTAL: fileMetrics(97, 95),
    });
    expect(violations).toEqual([]);
  });

  it('fails for a module below the branch threshold even when global totals pass', () => {
    // One small module at 50% branches hidden behind strong files.
    const violations = checkSummary({
      'src/server/big.ts': fileMetrics(100, 100),
      'src/server/small.ts': fileMetrics(100, 50),
      TOTAL: fileMetrics(100, 90),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('src/server/small.ts');
    expect(violations[0]).toContain('branches 50% < 90%');
  });

  it('fails for a module below the line threshold', () => {
    const violations = checkSummary({
      'src/server/uncovered.ts': fileMetrics(42, 100, 100, 100),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('lines 42% < 90%');
  });

  it('reports all violations across files and metrics', () => {
    const violations = checkSummary({
      'a.ts': fileMetrics(50, 50, 50, 50),
      'b.ts': fileMetrics(95, 10, 95, 95),
    });
    // a.ts: 4 metrics below; b.ts: branches below.
    expect(violations).toHaveLength(5);
  });

  it('flags missing metrics instead of silently passing', () => {
    const violations = checkSummary({
      'a.ts': { lines: { pct: 100, covered: 10, total: 10 } },
    });
    expect(violations.some((v) => v.includes('missing branches'))).toBe(true);
  });

  it('rejects a missing or malformed summary', () => {
    expect(checkSummary(null)).toHaveLength(1);
    expect(checkSummary(undefined)[0]).toContain('missing');
  });

  it('thresholds default to 90 across all metrics', () => {
    expect(DEFAULT_THRESHOLDS).toEqual({
      lines: 90,
      branches: 90,
      functions: 90,
      statements: 90,
    });
  });

  it('honors custom thresholds', () => {
    const violations = checkSummary(
      { 'a.ts': fileMetrics(80, 80, 100, 100) },
      { lines: 75, branches: 75, functions: 90, statements: 90 },
    );
    expect(violations).toEqual([]);
    const strict = checkSummary(
      { 'a.ts': fileMetrics(80, 80, 100, 100) },
      { lines: 85, branches: 85, functions: 90, statements: 90 },
    );
    expect(strict).toHaveLength(2);
  });
});

describe('checkSummary hardening (F0 review item 7)', () => {
  it('rejects an empty summary instead of passing', () => {
    const violations = checkSummary({});
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('empty');
  });

  it('rejects an aggregate-only summary (no per-file entries)', () => {
    const violations = checkSummary({
      total: fileMetrics(99, 99),
      TOTAL: fileMetrics(99, 99),
      'All files': fileMetrics(99, 99),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('empty');
  });

  it('fails when an inventory file is missing from the report', () => {
    const violations = checkSummary(
      { 'src/server/a.ts': fileMetrics(95, 95) },
      DEFAULT_THRESHOLDS,
      ['src/server/a.ts', 'src/server/b.ts', 'src/client/App.tsx'],
    );
    const missing = violations.filter((v) => v.includes('missing from the coverage report'));
    expect(missing).toHaveLength(2);
    expect(missing.some((v) => v.includes('src/server/b.ts'))).toBe(true);
    expect(missing.some((v) => v.includes('src/client/App.tsx'))).toBe(true);
  });

  it('passes the inventory check when every file is reported', () => {
    const violations = checkSummary(
      { 'src/server/a.ts': fileMetrics(95, 95), 'src/server/b.ts': fileMetrics(95, 95) },
      DEFAULT_THRESHOLDS,
      ['src/server/a.ts', 'src/server/b.ts'],
    );
    expect(violations).toEqual([]);
  });

  it('rejects invalid percentages instead of silently passing', () => {
    const base = fileMetrics(95, 95);
    const violations = checkSummary({
      'a.ts': { ...base, lines: { pct: 'abc', covered: 1, total: 10 } },
      'b.ts': { ...base, branches: { pct: 150, covered: 15, total: 10 } },
      'c.ts': { ...base, functions: { pct: -5, covered: 0, total: 10 } },
    });
    expect(violations.filter((v) => v.includes('invalid'))).toHaveLength(3);
  });

  it('rejects files with no recorded lines (instrumentation gaps)', () => {
    const base = fileMetrics(95, 95);
    const violations = checkSummary({
      'a.ts': { ...base, lines: { pct: 100, covered: 0, total: 0 } },
    });
    expect(violations.some((v) => v.includes('no recorded lines'))).toBe(true);
  });

  it('accepts zero branch/function points (vacuously covered at 100%)', () => {
    const base = fileMetrics(95, 95);
    const violations = checkSummary({
      'a.ts': {
        ...base,
        branches: { pct: 100, covered: 0, total: 0 },
        functions: { pct: 100, covered: 0, total: 0 },
      },
    });
    expect(violations).toEqual([]);
  });
});

describe('normalizeKey / normalizeSummary', () => {
  const root = 'D:/repo/acc';

  it('turns absolute platform paths into repo-relative slash paths', () => {
    expect(normalizeKey('D:\\repo\\acc\\src\\server\\config.ts', root)).toBe(
      'src/server/config.ts',
    );
    expect(normalizeKey('D:/repo/acc/src/server/config.ts', root)).toBe('src/server/config.ts');
    expect(normalizeKey('./src/server/config.ts', root)).toBe('src/server/config.ts');
  });

  it('drops aggregate entries and normalizes the rest', () => {
    const normalized = normalizeSummary(
      {
        total: { pct: 99 },
        TOTAL: { pct: 99 },
        'All files': { pct: 99 },
        'D:\\repo\\acc\\src\\server\\config.ts': { pct: 95 },
      },
      root,
    );
    expect(Object.keys(normalized)).toEqual(['src/server/config.ts']);
  });
});

describe('production-source inventory', () => {
  it('classifies non-production sources', () => {
    expect(isNonProductionSource('server/a.test.ts')).toBe(true);
    expect(isNonProductionSource('client/a.test.tsx')).toBe(true);
    expect(isNonProductionSource('server/a.spec.ts')).toBe(true);
    expect(isNonProductionSource('client/vite-env.d.ts')).toBe(true);
    expect(isNonProductionSource('shared/types.ts')).toBe(true);
    expect(isNonProductionSource('server/config.ts')).toBe(false);
    expect(isNonProductionSource('client/App.tsx')).toBe(false);
  });

  it('collects the real repository inventory', () => {
    const rootDir = fileURLToPath(new URL('../..', import.meta.url));
    const inventory: string[] = collectProductionSources(rootDir);

    expect(inventory).toContain('src/server/config.ts');
    expect(inventory).toContain('src/server/index.ts');
    expect(inventory).toContain('src/server/db/database.ts');
    expect(inventory).toContain('src/client/App.tsx');
    expect(inventory).toContain('src/client/main.tsx');

    // Excluded classes never enter the inventory.
    expect(inventory.some((f) => f.includes('.test.'))).toBe(false);
    expect(inventory.some((f) => f.includes('.spec.'))).toBe(false);
    expect(inventory.some((f) => f.endsWith('.d.ts'))).toBe(false);
    expect(inventory).not.toContain('src/shared/types.ts');
    expect(inventory).not.toContain('src/client/vite-env.d.ts');

    // Sorted and slash-normalized.
    expect(inventory).toEqual([...inventory].sort());
    expect(inventory.every((f) => !f.includes('\\'))).toBe(true);
  });
});

// Final-review finding 1 (P2): the blanket `types.ts` coverage exclusion hid
// src/server/progress-log/types.ts (ProgressLogError + the format constants —
// RUNTIME code) from the gate. The classification is now by CONTENT: a
// declaration-only types.ts is non-production; a types.ts carrying runtime
// code is production and must stay measured.
describe('types.ts classification is by content, not filename (final-review finding 1)', () => {
  it('classifies a declaration-only types.ts as non-production', () => {
    const source = [
      'export interface HealthResponse {',
      "  status: 'ok' | 'error';",
      '}',
      'export type RunId = string;',
      '',
    ].join('\n');
    expect(isNonProductionSource('shared/types.ts', source)).toBe(true);
  });

  it('classifies a types.ts with a runtime class or constant as PRODUCTION', () => {
    // A typed error class (runtime constructor).
    const withClass = [
      'export interface ProgressLogEntry { seq: number }',
      'export class ProgressLogError extends Error {',
      "  this.name = 'ProgressLogError';",
      '}',
    ].join('\n');
    expect(isNonProductionSource('server/progress-log/types.ts', withClass)).toBe(false);
    // A runtime constant (no class).
    const withConst = ["export const LOG_FILE_NAME = '.ai-progress.log';", ''].join('\n');
    expect(isNonProductionSource('server/progress-log/types.ts', withConst)).toBe(false);
    // An enum / function / default export are runtime too.
    expect(isNonProductionSource('a/types.ts', 'export enum E { A }')).toBe(false);
    expect(isNonProductionSource('a/types.ts', 'export function f(): void {}')).toBe(false);
    expect(isNonProductionSource('a/types.ts', 'export default class X {}')).toBe(false);
  });

  it('does not trip on a property or type MEMBER named like a runtime keyword', () => {
    // `class:` / `const:` as object-type property names are declarations, not
    // runtime statements — the conservative check must not misfire on them.
    const source = [
      'export interface Node {',
      '  class: string;',
      '  const: number;',
      '  function: boolean;',
      '}',
      'export type Alias = { kind: "types" };',
      '',
    ].join('\n');
    expect(isNonProductionSource('shared/types.ts', source)).toBe(true);
  });

  it('keeps the path-only conservative fallback (declaration-only assumption)', () => {
    // Without content, a types.ts is assumed declaration-only (non-production);
    // the inventory collector always supplies content for real classification.
    expect(isNonProductionSource('shared/types.ts')).toBe(true);
    expect(isNonProductionSource('server/progress-log/types.ts')).toBe(true);
    expect(isNonProductionSource('server/config.ts')).toBe(false);
  });

  it('collects the declaration-only types modules for the instrumentation exclusion', () => {
    const rootDir = fileURLToPath(new URL('../..', import.meta.url));
    const declarationOnly = collectDeclarationOnlyTypesModules(rootDir);
    // The real declaration-only module is excluded from instrumentation …
    expect(declarationOnly).toContain('src/shared/types.ts');
    // … while the runtime types.ts is NOT (it stays measured).
    expect(declarationOnly).not.toContain('src/server/progress-log/types.ts');
    // Every entry really is a declaration-only types.ts.
    for (const rel of declarationOnly) {
      expect(rel.endsWith('types.ts')).toBe(true);
    }
  });

  it('the real inventory measures progress-log/types.ts and skips shared/types.ts', () => {
    const rootDir = fileURLToPath(new URL('../..', import.meta.url));
    const inventory: string[] = collectProductionSources(rootDir);
    expect(inventory).toContain('src/server/progress-log/types.ts');
    expect(inventory).not.toContain('src/shared/types.ts');
  });
});

// Re-review finding (P2, request 6bbc6fb6): the runtime-keyword BLACKLIST regex
// misclassified EXECUTABLE types.ts modules as declaration-only — a destructuring
// value declaration (`export const { value } = …`) and module-level expression
// statements matched neither `const <ident>` nor any other blacklist arm, so they
// fell through to "declaration-only" and were excluded from the gate. The fix is
// a FAIL-CLOSED whitelist driven by the TypeScript parser: a module is
// declaration-only ONLY when every top-level statement is positively recognized
// type-level syntax; every unknown/runtime construct defaults to MEASURED. These
// tests cover BOTH lists.
describe('types.ts classification is a fail-closed whitelist (re-review 6bbc6fb6)', () => {
  const MEASURED = false;
  const DECLARATION_ONLY = true;

  it('measures the reviewer counterexamples the blacklist regex missed', () => {
    // Destructuring value declaration — `const` + `{` matched neither blacklist arm.
    expect(isNonProductionSource('a/types.ts', 'export const { value } = { value: 1 };')).toBe(
      MEASURED,
    );
    // Module-level expression statements carry no declaration keyword at all.
    expect(isNonProductionSource('a/types.ts', 'register();\ndoThing(x);')).toBe(MEASURED);
    // A plain value declaration with an initializer.
    expect(isNonProductionSource('a/types.ts', 'export const value = 1;')).toBe(MEASURED);
  });

  it('measures every runtime construct, not just the blacklisted keywords', () => {
    expect(isNonProductionSource('a/types.ts', 'export class C {}')).toBe(MEASURED);
    expect(isNonProductionSource('a/types.ts', 'export enum E { A }')).toBe(MEASURED);
    expect(isNonProductionSource('a/types.ts', 'export function f(): void {}')).toBe(MEASURED);
    expect(isNonProductionSource('a/types.ts', 'export default 42;')).toBe(MEASURED);
    expect(isNonProductionSource('a/types.ts', 'let counter = 0;\nvar x = 1;')).toBe(MEASURED);
  });

  it('defaults unknown and ambiguous constructs to MEASURED (fail closed)', () => {
    // A value re-export is not positively type-only => measured.
    expect(isNonProductionSource('a/types.ts', 'export { Foo };')).toBe(MEASURED);
    // A plain (non-`type`) import may bind a value => measured.
    expect(isNonProductionSource('a/types.ts', "import { Foo } from './x';")).toBe(MEASURED);
    // A side-effect import is runtime => measured.
    expect(isNonProductionSource('a/types.ts', "import './side-effect';")).toBe(MEASURED);
    // Unparseable source must not be treated as declaration-only.
    expect(isNonProductionSource('a/types.ts', 'export interface { broken')).toBe(MEASURED);
  });

  it('positively recognizes declaration-only modules (the exclusion list)', () => {
    // Interface with a type parameter — the real parser handles `<T>`.
    expect(isNonProductionSource('a/types.ts', 'export interface Foo<T> { a: T }')).toBe(
      DECLARATION_ONLY,
    );
    // Type-only import + interface.
    expect(
      isNonProductionSource(
        'a/types.ts',
        "import type { Foo } from './x';\nexport interface Bar { a: Foo }",
      ),
    ).toBe(DECLARATION_ONLY);
    // Type-only re-export.
    expect(isNonProductionSource('a/types.ts', 'export type { Foo };')).toBe(DECLARATION_ONLY);
    // Ambient declarations emit no runtime code.
    expect(
      isNonProductionSource('a/types.ts', 'declare const X: number;\ndeclare function f(): void;'),
    ).toBe(DECLARATION_ONLY);
    // Empty and comment-only modules carry no runtime code.
    expect(isNonProductionSource('a/types.ts', '')).toBe(DECLARATION_ONLY);
    expect(isNonProductionSource('a/types.ts', '// only a comment\n')).toBe(DECLARATION_ONLY);
  });

  it('keeps the real repository classification intact under the whitelist', () => {
    const rootDir = fileURLToPath(new URL('../..', import.meta.url));
    // The declaration-only module stays excluded from instrumentation …
    expect(collectDeclarationOnlyTypesModules(rootDir)).toContain('src/shared/types.ts');
    // … the runtime module stays measured …
    expect(collectDeclarationOnlyTypesModules(rootDir)).not.toContain(
      'src/server/progress-log/types.ts',
    );
    // … and the inventory/gate agree with the instrumentation exclusion.
    const inventory: string[] = collectProductionSources(rootDir);
    expect(inventory).toContain('src/server/progress-log/types.ts');
    expect(inventory).not.toContain('src/shared/types.ts');
  });
});

// Re-review round 2 finding (P2, request 7513a89f): the TypeScript-parser
// whitelist never checked `sourceFile.parseDiagnostics`. `ts.createSourceFile`
// RECOVERS from syntax errors instead of throwing, so malformed input can
// produce a partial AST that the whitelist reads as declaration-only (or, with
// zero statements, as an empty module) and EXCLUDES from the gate — a
// coverage-gap hole the try/catch (which only catches throws) did not close.
describe('types.ts classification fails closed on parser diagnostics (re-review 7513a89f)', () => {
  it('measures a recovered whitelisted node: `interface Broken {` (TS1005)', () => {
    // The parser recovers to an InterfaceDeclaration-looking node, but the
    // TS1005 diagnostic must force it to MEASURED, never declaration-only.
    expect(isNonProductionSource('a/types.ts', 'interface Broken {')).toBe(false);
  });

  it('measures malformed input with zero statements: an unterminated block comment (TS1010)', () => {
    // Zero statements must NOT trip the empty-file shortcut into
    // declaration-only; the TS1010 diagnostic forces MEASURED.
    expect(isNonProductionSource('a/types.ts', '/* unterminated')).toBe(false);
  });

  it('measures an unclosed interface body', () => {
    expect(isNonProductionSource('a/types.ts', 'export interface Foo { a: number ')).toBe(false);
  });

  it('still recognizes valid empty / comment-only / terminated-block-comment modules', () => {
    // The parseDiagnostics check must not break the legitimately empty cases
    // (they carry no diagnostics): empty, line-comment-only, and a TERMINATED
    // block comment are all declaration-only.
    expect(isNonProductionSource('a/types.ts', '')).toBe(true);
    expect(isNonProductionSource('a/types.ts', '// only a comment\n')).toBe(true);
    expect(isNonProductionSource('a/types.ts', '/* terminated */\n')).toBe(true);
  });
});
