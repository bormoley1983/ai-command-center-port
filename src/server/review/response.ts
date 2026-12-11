/**
 * F5-1 reviewer response contract (slice F5-1b) — the structured,
 * VERSIONED, bounded reviewer output validated as UNTRUSTED.
 *
 * ADR 0007: "The reviewer response is validated as untrusted output at
 * the dispatch boundary: a schema version; outcome (approved |
 * changes_requested | rejected); findings with a severity enum, bounded
 * message and bounded evidence references; observed check references
 * that must match recorded check IDs of the proposal; bounded
 * limitations and suggested corrections. Malformed output ... are
 * rejected; a provider error is recorded as an invocation failure,
 * never as a finding."
 *
 * Evidence-reference policy (reviewer condition G3 — which references
 * must resolve vs free-text claims):
 * - `observedCheckIds` are the VERIFIED evidence links: integers that
 *   MUST resolve to recorded checks of the bound proposal (membership
 *   enforced by the invocation store at finalize — reviewers never
 *   author check results).
 * - `finding.evidenceRef` is a bounded INERT free-text CLAIM: it is
 *   never fetched, never resolved, never interpreted; it is stored
 *   verbatim and rendered escaped (control characters are rejected at
 *   the boundary so hostile markup stays inert). Provider-controlled
 *   references are NEVER fetched by the service (G3).
 *
 * Every string bound rejects control characters (U+0000-U+001F, U+007F)
 * — the reviewer output is data, never instructions or markup.
 */
import { z } from 'zod';

/** The response schema version (bumping it is a reviewed contract change). */
export const REVIEW_RESPONSE_SCHEMA_VERSION = 1;

/** The bounded severity ladder (F5-0 inventory: findings carry a severity enum). */
export const REVIEW_FINDING_SEVERITIES = ['info', 'warning', 'error', 'critical'] as const;

/** Bounds (generous enough for real reviews; hard limits for untrusted input). */
export const MAX_REVIEW_FINDINGS = 50;
export const MAX_REVIEW_MESSAGE_LENGTH = 2000;
export const MAX_REVIEW_EVIDENCE_REF_LENGTH = 200;
export const MAX_REVIEW_OBSERVED_CHECK_IDS = 100;
export const MAX_REVIEW_LIMITATIONS_LENGTH = 2000;
export const MAX_REVIEW_CORRECTIONS_LENGTH = 4000;

/** Control characters make a string hostile (escaped rendering is the
 *  display-side guarantee; the contract rejects them outright). Scanned
 *  by char code — a regex literal here would trip no-control-regex. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function boundedText(maxLength: number): z.ZodType<string> {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => value.trim().length > 0, 'must not be blank')
    .refine((value) => !hasControlCharacter(value), 'must not contain control characters');
}

const findingSchema = z
  .object({
    severity: z.enum(REVIEW_FINDING_SEVERITIES),
    message: boundedText(MAX_REVIEW_MESSAGE_LENGTH),
    // OPTIONAL inert claim — never a resolvable link (see the policy
    // above); an empty string is invalid (omit it instead).
    evidenceRef: boundedText(MAX_REVIEW_EVIDENCE_REF_LENGTH).optional(),
  })
  .strict();

export const reviewerResponseSchema = z
  .object({
    schemaVersion: z.literal(REVIEW_RESPONSE_SCHEMA_VERSION),
    outcome: z.enum(['approved', 'changes_requested', 'rejected']),
    findings: z.array(findingSchema).max(MAX_REVIEW_FINDINGS),
    // Verified evidence links: integers resolving to the proposal's
    // recorded checks (membership enforced at finalize).
    observedCheckIds: z.array(z.number().int().positive()).max(MAX_REVIEW_OBSERVED_CHECK_IDS),
    limitations: boundedText(MAX_REVIEW_LIMITATIONS_LENGTH).optional(),
    suggestedCorrections: boundedText(MAX_REVIEW_CORRECTIONS_LENGTH).optional(),
  })
  .strict();

export interface ReviewerResponseFinding {
  severity: (typeof REVIEW_FINDING_SEVERITIES)[number];
  message: string;
  evidenceRef?: string;
}

export interface ReviewerResponse {
  schemaVersion: typeof REVIEW_RESPONSE_SCHEMA_VERSION;
  outcome: 'approved' | 'changes_requested' | 'rejected';
  findings: ReviewerResponseFinding[];
  observedCheckIds: number[];
  limitations?: string;
  suggestedCorrections?: string;
}

export type ReviewerResponseParseResult =
  { ok: true; value: ReviewerResponse } | { ok: false; reason: string };

/**
 * Validate one reviewer payload as UNTRUSTED output. A parse failure is
 * a PROVIDER ERROR (the invocation fails as invalid output) — never a
 * finding, never a partial review.
 */
export function parseReviewerResponse(content: string): ReviewerResponseParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'the reviewer response is not valid JSON' };
  }
  const result = reviewerResponseSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue !== undefined && issue.path.length > 0 ? issue.path.join('.') : 'response';
    return {
      ok: false,
      reason: `invalid reviewer response at ${path}: ${issue?.message ?? 'unknown'}`,
    };
  }
  return { ok: true, value: result.data as ReviewerResponse };
}
