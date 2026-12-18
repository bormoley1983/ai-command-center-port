/**
 * F5-1 reviewer response contract (slice F5-1b) — unit tests.
 *
 * The structured, VERSIONED, bounded reviewer response validated as
 * UNTRUSTED provider output (ADR 0007; plan F5-1: "Reject malformed
 * output"; reviewer JOB_DONE G3/G5 conditions: define which evidence
 * references must resolve vs free-text claims; validate allowed
 * shape/ownership; a JSON-mode probe is evidence only of what it
 * exercises — EVERY response is validated independently).
 *
 * Contract under test (src/server/review/response.ts):
 * - schemaVersion literal 1 (unknown versions rejected).
 * - outcome enum: approved | changes_requested | rejected.
 * - findings[]: bounded count; severity enum (bounded ladder);
 *   bounded message; OPTIONAL inert evidenceRef (bounded, no control
 *   characters — a free-text CLAIM, never a resolvable link; the
 *   verified evidence links are observedCheckIds).
 * - observedCheckIds: bounded integer array (membership against the
 *   proposal's recorded checks is enforced by the store at finalize).
 * - limitations / suggestedCorrections: bounded optional strings.
 * - Unknown fields REJECTED (strict); control characters rejected in
 *   every string (hostile markup stays inert).
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_REVIEW_EVIDENCE_REF_LENGTH,
  MAX_REVIEW_FINDINGS,
  MAX_REVIEW_MESSAGE_LENGTH,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_RESPONSE_SCHEMA_VERSION,
  parseReviewerResponse,
} from '../../src/server/review/response.js';

function validResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'approved',
    findings: [],
    observedCheckIds: [],
    ...overrides,
  });
}

describe('parseReviewerResponse — the untrusted-output contract', () => {
  it('accepts a valid approved response with no findings', () => {
    const result = parseReviewerResponse(validResponse());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.schemaVersion).toBe(REVIEW_RESPONSE_SCHEMA_VERSION);
    expect(result.value.outcome).toBe('approved');
    expect(result.value.findings).toEqual([]);
    expect(result.value.observedCheckIds).toEqual([]);
  });

  it('accepts every outcome and severity ladder value', () => {
    for (const outcome of ['approved', 'changes_requested', 'rejected'] as const) {
      const result = parseReviewerResponse(validResponse({ outcome }));
      expect(result.ok).toBe(true);
    }
    for (const severity of REVIEW_FINDING_SEVERITIES) {
      const result = parseReviewerResponse(
        validResponse({ findings: [{ severity, message: 'm' }] }),
      );
      expect(result.ok).toBe(true);
    }
  });

  it('accepts optional bounded limitations and corrections', () => {
    const result = parseReviewerResponse(
      validResponse({
        limitations: 'could not run integration checks',
        suggestedCorrections: 'rename the helper',
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects non-JSON content as a provider error (never a finding)', () => {
    for (const content of ['', 'not json', '{"outcome":', '[1,2,3]', 'null', '"plain text"']) {
      const result = parseReviewerResponse(content);
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.reason).toMatch(/parse|json|object/i);
    }
  });

  it('rejects a missing or unknown schema version', () => {
    const missing = parseReviewerResponse(
      JSON.stringify({ outcome: 'approved', findings: [], observedCheckIds: [] }),
    );
    expect(missing.ok).toBe(false);
    const unknown = parseReviewerResponse(
      JSON.stringify({
        schemaVersion: 99,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    );
    expect(unknown.ok).toBe(false);
  });

  it('rejects an unknown outcome', () => {
    const result = parseReviewerResponse(validResponse({ outcome: 'lgtm' }));
    expect(result.ok).toBe(false);
  });

  it('rejects unknown fields (strict — no silent extras)', () => {
    const result = parseReviewerResponse(validResponse({ executeCommand: 'rm -rf /' }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toMatch(/unknown|unrecognized|extra/i);
  });

  it('rejects an unknown field nested in a finding', () => {
    const result = parseReviewerResponse(
      validResponse({ findings: [{ severity: 'info', message: 'm', action: 'write' }] }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects an unknown severity (bounded ladder)', () => {
    const result = parseReviewerResponse(
      validResponse({ findings: [{ severity: 'catastrophic', message: 'm' }] }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects an empty severity or message', () => {
    expect(
      parseReviewerResponse(validResponse({ findings: [{ severity: '', message: 'm' }] })).ok,
    ).toBe(false);
    expect(
      parseReviewerResponse(validResponse({ findings: [{ severity: 'info', message: '' }] })).ok,
    ).toBe(false);
    expect(
      parseReviewerResponse(validResponse({ findings: [{ severity: 'info', message: '   ' }] })).ok,
    ).toBe(false);
  });

  it('rejects a finding missing severity or message', () => {
    expect(parseReviewerResponse(validResponse({ findings: [{ message: 'm' }] })).ok).toBe(false);
    expect(parseReviewerResponse(validResponse({ findings: [{ severity: 'info' }] })).ok).toBe(
      false,
    );
  });

  it('enforces the finding count bound', () => {
    const findings = Array.from({ length: MAX_REVIEW_FINDINGS + 1 }, (_, i) => ({
      severity: 'info',
      message: `m${String(i)}`,
    }));
    expect(parseReviewerResponse(validResponse({ findings })).ok).toBe(false);
    const atBound = findings.slice(0, MAX_REVIEW_FINDINGS);
    expect(parseReviewerResponse(validResponse({ findings: atBound })).ok).toBe(true);
  });

  it('enforces the message length bound', () => {
    const result = parseReviewerResponse(
      validResponse({
        findings: [{ severity: 'info', message: 'x'.repeat(MAX_REVIEW_MESSAGE_LENGTH + 1) }],
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('treats evidenceRef as an inert bounded free-text claim', () => {
    const ok = parseReviewerResponse(
      validResponse({
        findings: [{ severity: 'info', message: 'm', evidenceRef: 'see run 7 check 2' }],
      }),
    );
    expect(ok.ok).toBe(true);
    // Over-long references are rejected (bounded shape).
    const tooLong = parseReviewerResponse(
      validResponse({
        findings: [
          {
            severity: 'info',
            message: 'm',
            evidenceRef: 'x'.repeat(MAX_REVIEW_EVIDENCE_REF_LENGTH + 1),
          },
        ],
      }),
    );
    expect(tooLong.ok).toBe(false);
    // Control characters are rejected — hostile markup stays inert.
    const hostile = parseReviewerResponse(
      validResponse({
        findings: [
          { severity: 'info', message: 'm', evidenceRef: '<script>\u0000alert(1)</script>' },
        ],
      }),
    );
    expect(hostile.ok).toBe(false);
    // An empty-string evidenceRef is rejected (omit it instead).
    const empty = parseReviewerResponse(
      validResponse({ findings: [{ severity: 'info', message: 'm', evidenceRef: '' }] }),
    );
    expect(empty.ok).toBe(false);
  });

  it('rejects control characters in messages, limitations and corrections', () => {
    expect(
      parseReviewerResponse(validResponse({ findings: [{ severity: 'info', message: 'm\u0007' }] }))
        .ok,
    ).toBe(false);
    expect(parseReviewerResponse(validResponse({ limitations: 'a\u001bb' })).ok).toBe(false);
    expect(parseReviewerResponse(validResponse({ suggestedCorrections: 'c\u0000d' })).ok).toBe(
      false,
    );
  });

  it('rejects non-integer or negative observed check ids', () => {
    expect(parseReviewerResponse(validResponse({ observedCheckIds: [1.5] })).ok).toBe(false);
    expect(parseReviewerResponse(validResponse({ observedCheckIds: [-1] })).ok).toBe(false);
    expect(parseReviewerResponse(validResponse({ observedCheckIds: ['3'] })).ok).toBe(false);
  });

  it('rejects missing required fields (findings / observedCheckIds)', () => {
    expect(
      parseReviewerResponse(
        JSON.stringify({ schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION, outcome: 'approved' }),
      ).ok,
    ).toBe(false);
    expect(
      parseReviewerResponse(
        JSON.stringify({
          schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
          outcome: 'approved',
          findings: [],
        }),
      ).ok,
    ).toBe(false);
  });
});
