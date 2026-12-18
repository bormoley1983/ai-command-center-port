/**
 * Worker correction response contract — unit tests (F5 remediation
 * slice 2, finding 1, P1).
 *
 * The worker role call's output is validated as UNTRUSTED at the
 * handoff boundary: a malformed response, unknown field or
 * over-bound value is a typed rejection — the handoff records
 * `invalid_output` and NOTHING becomes a proposal. These tests pin
 * EVERY rejection branch + the bounds + the valid shapes.
 */
import { describe, expect, it } from 'vitest';
import {
  parseWorkerCorrectionResponse,
  WORKER_CORRECTION_SCHEMA_VERSION,
  WORKER_CORRECTION_SUMMARY_MAX,
  WORKER_CORRECTION_CORRECTIONS_MAX,
  WORKER_CORRECTION_CORRECTION_MAX,
  WORKER_CORRECTION_LIMITATIONS_MAX,
  WORKER_CORRECTION_OPERATIONS_MAX,
  WORKER_CORRECTION_CONTENT_MAX,
  WORKER_CORRECTION_TOTAL_CONTENT_MAX,
  WORKER_CORRECTION_PATH_MAX,
} from '../../src/server/worker/correction-response.js';

function valid(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
    analysisResult: { summary: 'corrected', corrections: ['a', 'b'] },
    ...overrides,
  });
}

function expectReject(content: string, part: string): void {
  const result = parseWorkerCorrectionResponse(content);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain(part);
  }
}

describe('valid shapes', () => {
  it('accepts the minimal valid response', () => {
    const result = parseWorkerCorrectionResponse(
      valid({ analysisResult: { summary: 'ok', corrections: [] } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'ok', corrections: [] },
      });
    }
  });

  it('accepts the full valid response (limitations included)', () => {
    const result = parseWorkerCorrectionResponse(
      valid({ limitations: 'the integration checks were not run' }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.limitations).toBe('the integration checks were not run');
    }
  });

  it('accepts values AT the bounds', () => {
    const result = parseWorkerCorrectionResponse(
      valid({
        analysisResult: {
          summary: 'x'.repeat(WORKER_CORRECTION_SUMMARY_MAX),
          corrections: Array.from({ length: WORKER_CORRECTION_CORRECTIONS_MAX }, () =>
            'y'.repeat(WORKER_CORRECTION_CORRECTION_MAX),
          ),
        },
        limitations: 'z'.repeat(WORKER_CORRECTION_LIMITATIONS_MAX),
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe('rejections — structure', () => {
  it('rejects non-JSON content', () => {
    expectReject('not-json{{', 'not valid JSON');
  });

  it('rejects a JSON array / null / scalar', () => {
    expectReject('[1, 2]', 'not a JSON object');
    expectReject('null', 'not a JSON object');
    expectReject('"text"', 'not a JSON object');
  });

  it('rejects an unknown top-level field', () => {
    expectReject(valid({ executeCommand: 'rm -rf /' }), 'unknown field "executeCommand"');
  });

  it('rejects a missing or wrong schemaVersion', () => {
    expectReject(
      JSON.stringify({ analysisResult: { summary: 'ok', corrections: [] } }),
      `schemaVersion must be ${String(WORKER_CORRECTION_SCHEMA_VERSION)}`,
    );
    expectReject(
      valid({ schemaVersion: 99 }),
      `schemaVersion must be ${String(WORKER_CORRECTION_SCHEMA_VERSION)}`,
    );
  });

  it('rejects a missing / non-object / array analysisResult', () => {
    expectReject(
      JSON.stringify({ schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION }),
      'requires an analysisResult object',
    );
    expectReject(
      JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: 'summary',
      }),
      'requires an analysisResult object',
    );
    expectReject(
      JSON.stringify({ schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION, analysisResult: [] }),
      'requires an analysisResult object',
    );
  });

  it('rejects an unknown analysisResult field', () => {
    expectReject(
      JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'ok', corrections: [], applied: true },
      }),
      'unknown field "applied"',
    );
  });
});

describe('rejections — bounds and types', () => {
  it('rejects an empty / non-string summary', () => {
    expectReject(valid({ analysisResult: { summary: '', corrections: [] } }), 'non-empty summary');
    expectReject(valid({ analysisResult: { summary: 42, corrections: [] } }), 'non-empty summary');
  });

  it('rejects an over-bound summary', () => {
    expectReject(
      valid({
        analysisResult: { summary: 'x'.repeat(WORKER_CORRECTION_SUMMARY_MAX + 1), corrections: [] },
      }),
      `summary exceeds ${String(WORKER_CORRECTION_SUMMARY_MAX)} characters`,
    );
  });

  it('rejects a missing / non-array corrections', () => {
    expectReject(
      JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'ok' },
      }),
      'requires a corrections array',
    );
    expectReject(
      valid({ analysisResult: { summary: 'ok', corrections: 'a' } }),
      'requires a corrections array',
    );
  });

  it('rejects too many corrections', () => {
    expectReject(
      valid({
        analysisResult: {
          summary: 'ok',
          corrections: Array.from({ length: WORKER_CORRECTION_CORRECTIONS_MAX + 1 }, () => 'c'),
        },
      }),
      `more than ${String(WORKER_CORRECTION_CORRECTIONS_MAX)} corrections`,
    );
  });

  it('rejects a non-string / empty / over-bound correction', () => {
    expectReject(
      valid({ analysisResult: { summary: 'ok', corrections: [42] } }),
      'non-empty string',
    );
    expectReject(
      valid({ analysisResult: { summary: 'ok', corrections: [''] } }),
      'non-empty string',
    );
    expectReject(
      valid({
        analysisResult: {
          summary: 'ok',
          corrections: ['x'.repeat(WORKER_CORRECTION_CORRECTION_MAX + 1)],
        },
      }),
      `correction exceeds ${String(WORKER_CORRECTION_CORRECTION_MAX)} characters`,
    );
  });

  it('rejects a non-string / over-bound limitations', () => {
    expectReject(valid({ limitations: 42 }), 'limitations must be a string');
    expectReject(
      valid({ limitations: 'x'.repeat(WORKER_CORRECTION_LIMITATIONS_MAX + 1) }),
      `limitations exceed ${String(WORKER_CORRECTION_LIMITATIONS_MAX)} characters`,
    );
  });
});

describe('operations (schema version 2 — P1-1 corrected intents)', () => {
  function withOperations(operations: unknown): string {
    return JSON.stringify({
      schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
      analysisResult: { summary: 'ok', corrections: [] },
      operations,
    });
  }

  it('accepts valid operations (content kinds + delete without content)', () => {
    const result = parseWorkerCorrectionResponse(
      withOperations([
        { kind: 'file_edit', relPath: 'src/x.ts', content: '// corrected\n' },
        { kind: 'file_create', relPath: 'src/y.ts', content: '// new\n' },
        { kind: 'file_delete', relPath: 'src/z.ts' },
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.operations).toHaveLength(3);
      expect(result.value.operations?.[2]).toEqual({ kind: 'file_delete', relPath: 'src/z.ts' });
    }
  });

  it('rejects a non-array operations', () => {
    expectReject(withOperations({ kind: 'file_edit' }), 'operations must be an array');
  });

  it('rejects more than the operations maximum', () => {
    expectReject(
      withOperations(
        Array.from({ length: WORKER_CORRECTION_OPERATIONS_MAX + 1 }, () => ({
          kind: 'file_delete',
          relPath: 'src/x.ts',
        })),
      ),
      `more than ${String(WORKER_CORRECTION_OPERATIONS_MAX)} operations`,
    );
  });

  it('rejects a non-object / null / array entry', () => {
    expectReject(withOperations(['file_edit']), 'operation must be an object');
    expectReject(withOperations([null]), 'operation must be an object');
  });

  it('rejects an unknown entry field', () => {
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: 'src/x.ts', content: 'x', extra: 1 }]),
      'unknown field "extra"',
    );
  });

  it('rejects a missing / non-string / empty relPath', () => {
    expectReject(withOperations([{ kind: 'file_edit', content: 'x' }]), 'requires a relPath');
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: '   ', content: 'x' }]),
      'requires a relPath',
    );
  });

  it('rejects an over-bound relPath', () => {
    expectReject(
      withOperations([
        { kind: 'file_edit', relPath: 'x'.repeat(WORKER_CORRECTION_PATH_MAX + 1), content: 'x' },
      ]),
      `relPath exceeds ${String(WORKER_CORRECTION_PATH_MAX)} characters`,
    );
  });

  it('rejects unsafe relPaths (absolute / traversal / drive)', () => {
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: '/etc/passwd', content: 'x' }]),
      'safe relative path',
    );
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: 'src/../../escape.ts', content: 'x' }]),
      'safe relative path',
    );
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: 'C:\\windows\\x.ts', content: 'x' }]),
      'safe relative path',
    );
  });

  it('rejects a content kind without string content', () => {
    expectReject(
      withOperations([{ kind: 'file_edit', relPath: 'src/x.ts' }]),
      'requires string content',
    );
    expectReject(
      withOperations([{ kind: 'file_create', relPath: 'src/x.ts', content: 42 }]),
      'requires string content',
    );
  });

  it('rejects over-bound content', () => {
    expectReject(
      withOperations([
        {
          kind: 'file_edit',
          relPath: 'src/x.ts',
          content: 'x'.repeat(WORKER_CORRECTION_CONTENT_MAX + 1),
        },
      ]),
      `content exceeds ${String(WORKER_CORRECTION_CONTENT_MAX)} characters`,
    );
  });

  it('rejects an over-bound TOTAL content', () => {
    // Nine files just under the per-file bound exceed the total bound.
    const perFile = WORKER_CORRECTION_CONTENT_MAX - 1000;
    const count = Math.floor(WORKER_CORRECTION_TOTAL_CONTENT_MAX / perFile) + 1;
    expectReject(
      withOperations(
        Array.from({ length: count }, (_, index) => ({
          kind: 'file_edit',
          relPath: `src/file-${String(index)}.ts`,
          content: 'x'.repeat(perFile),
        })),
      ),
      'total content characters',
    );
  });

  it('rejects a file_delete carrying content', () => {
    expectReject(
      withOperations([{ kind: 'file_delete', relPath: 'src/x.ts', content: 'x' }]),
      'must not carry content',
    );
  });
});

describe('the validated value is a clean copy', () => {
  it('returns a normalized object (no prototype pollution, stable key order)', () => {
    const result = parseWorkerCorrectionResponse(
      JSON.stringify({
        analysisResult: { corrections: ['b', 'a'], summary: 'ok' },
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        limitations: 'none',
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.analysisResult.corrections).toEqual(['b', 'a']);
      expect(Object.keys(result.value)).toEqual(['schemaVersion', 'analysisResult', 'limitations']);
      expect(Object.keys(result.value.analysisResult)).toEqual(['summary', 'corrections']);
    }
  });
});
