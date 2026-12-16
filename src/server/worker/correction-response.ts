/**
 * The worker correction response contract (F5 remediation slice 2 —
 * full-scope review finding 1, P1).
 *
 * The worker role call's output is validated as UNTRUSTED at the
 * handoff boundary (the same pattern as the reviewer response
 * contract, review/response.ts): a schema version; a bounded
 * correction summary + correction list; optional bounded limitations.
 * Malformed output, unknown fields and over-bound values are typed
 * failures — the handoff records `invalid_output` and NOTHING becomes
 * a proposal (a worker response is never a finding and never a state
 * transition by itself).
 *
 * The validated `analysisResult` becomes the FRESH IMMUTABLE proposal's
 * analysis result (submitRunProposal) — the plan F5-2 requires ("create
 * a new immutable proposal ... for each revision").
 */

/** The response contract's schema version (bump = a NEW contract). */
export const WORKER_CORRECTION_SCHEMA_VERSION = 1;

/** Bounds (documented; the delivery bound keeps the context bounded too). */
export const WORKER_CORRECTION_SUMMARY_MAX = 2000;
export const WORKER_CORRECTION_CORRECTIONS_MAX = 20;
export const WORKER_CORRECTION_CORRECTION_MAX = 500;
export const WORKER_CORRECTION_LIMITATIONS_MAX = 2000;

export interface WorkerCorrectionResponse {
  schemaVersion: typeof WORKER_CORRECTION_SCHEMA_VERSION;
  analysisResult: {
    summary: string;
    corrections: string[];
  };
  limitations?: string;
}

export type WorkerCorrectionParseResult =
  { ok: true; value: WorkerCorrectionResponse } | { ok: false; reason: string };

const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'analysisResult', 'limitations']);
const ANALYSIS_KEYS = new Set(['summary', 'corrections']);

/**
 * Validate the raw worker response content against the contract. Every
 * failure is a typed reason (the caller records `invalid_output`); a
 * partially valid document is NEVER salvaged.
 */
export function parseWorkerCorrectionResponse(content: string): WorkerCorrectionParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'the worker response is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'the worker response is not a JSON object' };
  }
  const doc = parsed as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, reason: `the worker response carries an unknown field "${key}"` };
    }
  }
  if (doc.schemaVersion !== WORKER_CORRECTION_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `the worker response schemaVersion must be ${String(WORKER_CORRECTION_SCHEMA_VERSION)} (got ${JSON.stringify(doc.schemaVersion)})`,
    };
  }
  const analysis = doc.analysisResult;
  if (typeof analysis !== 'object' || analysis === null || Array.isArray(analysis)) {
    return { ok: false, reason: 'the worker response requires an analysisResult object' };
  }
  const analysisDoc = analysis as Record<string, unknown>;
  for (const key of Object.keys(analysisDoc)) {
    if (!ANALYSIS_KEYS.has(key)) {
      return {
        ok: false,
        reason: `the worker response analysisResult carries an unknown field "${key}"`,
      };
    }
  }
  const summary = analysisDoc.summary;
  if (typeof summary !== 'string' || summary.trim() === '') {
    return { ok: false, reason: 'the worker response analysisResult requires a non-empty summary' };
  }
  if (summary.length > WORKER_CORRECTION_SUMMARY_MAX) {
    return {
      ok: false,
      reason: `the worker response summary exceeds ${String(WORKER_CORRECTION_SUMMARY_MAX)} characters`,
    };
  }
  const corrections = analysisDoc.corrections;
  if (!Array.isArray(corrections)) {
    return { ok: false, reason: 'the worker response analysisResult requires a corrections array' };
  }
  if (corrections.length > WORKER_CORRECTION_CORRECTIONS_MAX) {
    return {
      ok: false,
      reason: `the worker response carries more than ${String(WORKER_CORRECTION_CORRECTIONS_MAX)} corrections`,
    };
  }
  for (const correction of corrections) {
    if (typeof correction !== 'string' || correction.trim() === '') {
      return { ok: false, reason: 'every worker response correction must be a non-empty string' };
    }
    if (correction.length > WORKER_CORRECTION_CORRECTION_MAX) {
      return {
        ok: false,
        reason: `a worker response correction exceeds ${String(WORKER_CORRECTION_CORRECTION_MAX)} characters`,
      };
    }
  }
  if (doc.limitations !== undefined) {
    if (typeof doc.limitations !== 'string') {
      return { ok: false, reason: 'the worker response limitations must be a string' };
    }
    if (doc.limitations.length > WORKER_CORRECTION_LIMITATIONS_MAX) {
      return {
        ok: false,
        reason: `the worker response limitations exceed ${String(WORKER_CORRECTION_LIMITATIONS_MAX)} characters`,
      };
    }
  }
  return {
    ok: true,
    value: {
      schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
      analysisResult: {
        summary,
        corrections: [...(corrections as string[])],
      },
      ...(doc.limitations === undefined ? {} : { limitations: doc.limitations }),
    },
  };
}
