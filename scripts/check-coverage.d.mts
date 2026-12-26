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

/**
 * True for test files, ambient declarations and type-only modules. A
 * `types.ts` is non-production ONLY when declaration-only; when `source` is
 * supplied the classification is by content (a types.ts with runtime code is
 * production). Path-only callers keep the conservative declaration-only
 * assumption.
 */
export declare function isNonProductionSource(relativePath: string, source?: string): boolean;

/**
 * True when a `types.ts` module is declaration-only (interfaces, type aliases
 * and type-only exports, no runtime statement). A types.ts carrying runtime
 * code is production and must stay measured.
 */
export declare function isDeclarationOnlyTypesModule(source: string): boolean;

/**
 * Repo-relative slash paths of every DECLARATION-ONLY `types.ts` under
 * <rootDir>/src — the files coverage instrumentation may safely skip. A
 * types.ts with runtime code is NOT returned (it stays measured). Vitest's
 * glob-based coverage `exclude` consumes this list to narrow the blanket
 * `types.ts` exclusion, keeping instrumentation and the inventory gate in
 * lockstep from one content check.
 */
export declare function collectDeclarationOnlyTypesModules(rootDir: string): string[];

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
  platform?: string,
): string[];
