/**
 * Per-module coverage gate tests (F0 bootstrap).
 *
 * The development plan requires CI to "prove it fails for uncovered
 * production code and a module below the threshold". These tests feed the
 * gate synthetic summaries and prove it catches every violation class.
 */
import { describe, it, expect } from 'vitest';
import { checkSummary, DEFAULT_THRESHOLDS } from '../../scripts/check-coverage.mjs';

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
