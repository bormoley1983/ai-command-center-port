export declare const DEFAULT_THRESHOLDS: Readonly<{
  lines: number;
  branches: number;
  functions: number;
  statements: number;
}>;

export type Thresholds = {
  lines: number;
  branches: number;
  functions: number;
  statements: number;
};

/** True for test files, ambient declarations and type-only modules. */
export declare function isNonProductionSource(relativePath: string): boolean;

/**
 * Collect the production-source inventory: every .ts/.tsx under
 * <rootDir>/src that is not a test, ambient declaration or type-only
 * module. Paths are repo-relative with forward slashes.
 */
export declare function collectProductionSources(rootDir: string): string[];

/** Normalize a summary/report key to a repo-relative slash path. */
export declare function normalizeKey(key: string, rootDir: string): string;

/** Drop aggregate entries and turn absolute paths into repo-relative ones. */
export declare function normalizeSummary(
  summary: Record<string, unknown>,
  rootDir: string,
): Record<string, unknown>;

export declare function checkSummary(
  summary: unknown,
  thresholds?: Thresholds,
  inventory?: readonly string[],
): string[];
