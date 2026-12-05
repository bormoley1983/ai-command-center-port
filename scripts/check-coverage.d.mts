export declare const DEFAULT_THRESHOLDS: Readonly<{
  lines: number;
  branches: number;
  functions: number;
  statements: number;
}>;

export declare function checkSummary(
  summary: unknown,
  thresholds?: {
    lines: number;
    branches: number;
    functions: number;
    statements: number;
  },
): string[];
