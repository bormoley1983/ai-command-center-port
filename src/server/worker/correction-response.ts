/**
 * The worker correction response contract (F5 remediation slice 2,
 * review round 1 — request 9fceff8d).
 *
 * The worker role call's output is validated as UNTRUSTED at the
 * handoff boundary (the same pattern as the reviewer response
 * contract, review/response.ts): a schema version; a bounded
 * correction summary + correction list; optional bounded limitations;
 * and (schema version 2 — P1-1) the CORRECTED FILE OPERATIONS.
 *
 * P1-1 (round 1): a prose-only response could not carry a corrected
 * patch — for a patch-bearing candidate the assembled revision would
 * DROP the entire patch (the proposal assembler excludes the consumed
 * intents). The contract now carries machine-validated corrected
 * intents/content: the handoff (correction-handoff.ts) validates the
 * scope (every relPath within the approved scope — the bound proposal's
 * paths + the frozen plan's change paths), records the corrected
 * intents/content through the production operation/content machinery
 * and assembles EXACTLY those intents into the fresh proposal.
 * Out-of-scope output is REFUSED (the handoff records
 * `out_of_scope_output`; nothing is recorded or submitted).
 *
 * Malformed output, unknown fields, over-bound values, unsupported
 * operation kinds and path-traversal relPaths are typed rejections —
 * the handoff records `invalid_output` and NOTHING becomes a proposal
 * (a worker response is never a finding and never a state transition
 * by itself).
 *
 * The validated `analysisResult` becomes the fresh proposal's analysis
 * result; the validated `operations` become the fresh proposal's
 * corrected patch (plan F5-2: "create a new immutable proposal ... for
 * each revision").
 */

/** The response contract's schema version (bump = a NEW contract). */
export const WORKER_CORRECTION_SCHEMA_VERSION = 2;

/** Bounds (documented; the delivery bound keeps the context bounded too). */
export const WORKER_CORRECTION_SUMMARY_MAX = 2000;
export const WORKER_CORRECTION_CORRECTIONS_MAX = 20;
export const WORKER_CORRECTION_CORRECTION_MAX = 500;
export const WORKER_CORRECTION_LIMITATIONS_MAX = 2000;
export const WORKER_CORRECTION_OPERATIONS_MAX = 50;
/** Per-file corrected content bound (256 KiB). */
export const WORKER_CORRECTION_CONTENT_MAX = 262144;
/** Total corrected content bound (2 MiB). */
export const WORKER_CORRECTION_TOTAL_CONTENT_MAX = 2097152;
/** relPath bound (characters). */
export const WORKER_CORRECTION_PATH_MAX = 1000;

/**
 * The correction operation kinds: CONTENT corrections only. A move is
 * structural (two paths) — a correction response carrying `file_move`
 * is refused (re-issue as delete+create within scope); documented in
 * ADR 0012.
 */
export const CORRECTION_OPERATION_KINDS = ['file_create', 'file_edit', 'file_delete'] as const;
export type CorrectionOperationKind = (typeof CORRECTION_OPERATION_KINDS)[number];
const CORRECTION_OPERATION_KIND_SET = new Set<string>(CORRECTION_OPERATION_KINDS);
/** Kinds whose corrections carry content (file_delete carries none). */
const CONTENT_KINDS = new Set<string>(['file_create', 'file_edit']);

export interface WorkerCorrectionOperation {
  kind: CorrectionOperationKind;
  relPath: string;
  /** Required (and allowed) for file_create/file_edit; forbidden for file_delete. */
  content?: string;
}

export interface WorkerCorrectionResponse {
  schemaVersion: typeof WORKER_CORRECTION_SCHEMA_VERSION;
  analysisResult: {
    summary: string;
    corrections: string[];
  };
  limitations?: string;
  operations?: WorkerCorrectionOperation[];
}

export type WorkerCorrectionParseResult =
  { ok: true; value: WorkerCorrectionResponse } | { ok: false; reason: string };

const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'analysisResult', 'limitations', 'operations']);
const ANALYSIS_KEYS = new Set(['summary', 'corrections']);
const OPERATION_KEYS = new Set(['kind', 'relPath', 'content']);

/**
 * Validate the raw worker response content against the contract. Every
 * failure is a typed reason (the caller records `invalid_output`); a
 * partially valid document is NEVER salvaged. The SCOPE check (relPath
 * within the approved scope) is data-dependent and lives in the
 * handoff module — this parser validates structure, kinds and bounds.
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
  // --- P1-1: the corrected operations (optional here; the handoff
  // enforces presence for patch-bearing candidates — that policy is
  // data-dependent and lives there).
  let operations: WorkerCorrectionOperation[] | undefined;
  if (doc.operations !== undefined) {
    if (!Array.isArray(doc.operations)) {
      return { ok: false, reason: 'the worker response operations must be an array' };
    }
    if (doc.operations.length > WORKER_CORRECTION_OPERATIONS_MAX) {
      return {
        ok: false,
        reason: `the worker response carries more than ${String(WORKER_CORRECTION_OPERATIONS_MAX)} operations`,
      };
    }
    let totalContent = 0;
    const parsedOperations: WorkerCorrectionOperation[] = [];
    for (const entry of doc.operations) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return { ok: false, reason: 'every worker response operation must be an object' };
      }
      const op = entry as Record<string, unknown>;
      for (const key of Object.keys(op)) {
        if (!OPERATION_KEYS.has(key)) {
          return {
            ok: false,
            reason: `the worker response operation carries an unknown field "${key}"`,
          };
        }
      }
      const kind = op.kind;
      if (typeof kind !== 'string' || !CORRECTION_OPERATION_KIND_SET.has(kind)) {
        return {
          ok: false,
          reason:
            `the worker response operation kind must be one of ` +
            `${CORRECTION_OPERATION_KINDS.join(', ')} (got ${JSON.stringify(kind)})`,
        };
      }
      const relPath = op.relPath;
      if (typeof relPath !== 'string' || relPath.trim() === '') {
        return { ok: false, reason: 'every worker response operation requires a relPath' };
      }
      if (relPath.length > WORKER_CORRECTION_PATH_MAX) {
        return {
          ok: false,
          reason: `a worker response operation relPath exceeds ${String(WORKER_CORRECTION_PATH_MAX)} characters`,
        };
      }
      // Path safety: relative, no traversal, no absolute form.
      if (
        relPath.startsWith('/') ||
        relPath.startsWith('\\') ||
        /^[a-zA-Z]:/.test(relPath) ||
        relPath.split(/[\\/]/).includes('..')
      ) {
        return {
          ok: false,
          reason: `the worker response operation relPath must be a safe relative path (got ${JSON.stringify(relPath)})`,
        };
      }
      const contentValue = op.content;
      if (CONTENT_KINDS.has(kind)) {
        if (typeof contentValue !== 'string') {
          return {
            ok: false,
            reason: `a ${kind} correction requires string content`,
          };
        }
        if (contentValue.length > WORKER_CORRECTION_CONTENT_MAX) {
          return {
            ok: false,
            reason: `a worker response operation content exceeds ${String(WORKER_CORRECTION_CONTENT_MAX)} characters`,
          };
        }
        totalContent += contentValue.length;
        if (totalContent > WORKER_CORRECTION_TOTAL_CONTENT_MAX) {
          return {
            ok: false,
            reason: `the worker response operations exceed ${String(WORKER_CORRECTION_TOTAL_CONTENT_MAX)} total content characters`,
          };
        }
        parsedOperations.push({
          kind: kind as CorrectionOperationKind,
          relPath,
          content: contentValue,
        });
      } else {
        if (contentValue !== undefined) {
          return {
            ok: false,
            reason: `a ${kind} correction must not carry content`,
          };
        }
        parsedOperations.push({ kind: kind as CorrectionOperationKind, relPath });
      }
    }
    operations = parsedOperations;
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
      ...(operations === undefined ? {} : { operations }),
    },
  };
}
