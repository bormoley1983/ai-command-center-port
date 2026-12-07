/**
 * F3.3 plan schema unit tests (U3-adapted WritePlan).
 *
 * Coverage map:
 * - the upstream WritePlan shape (kinds, operations, UUID dependencies,
 *   shared verification resources, checks, reason) validates;
 * - the upstream `files(in:)` semantic guards port over: move requires
 *   a destination, a destination is move-only, shared resources need a
 *   check description, write kinds need changes, read/question carry
 *   none;
 * - StageFiles path hygiene (shape only at F3): empty/newline/NUL/'..';
 * - strictness (unknown keys fail) and UUID validation;
 * - WriteStageResult (done|replan|failed|blocked);
 * - the plan revision record schema (goal, steps, role assignments,
 *   read scope, commands) and PLAN_SCHEMA_VERSION pinning.
 */
import { describe, expect, it } from 'vitest';
import {
  PLAN_SCHEMA_VERSION,
  WRITE_PLAN_KINDS,
  parsePlanRevisionInput,
  parseWritePlanStep,
  parseWriteStageResult,
  validatePlanPath,
  writePlanStepSchema,
  type PlanRevisionInput,
  type WritePlanStep,
} from '../../src/server/runs/plan-schema.js';

const STEP_UUID = '3f8a1c2e-4b6d-4e8f-9a0b-1c2d3e4f5a6b';
const OTHER_UUID = '7e9d0c1b-2a3f-4e5d-8c7b-6a5f4e3d2c1b';

function validStep(overrides: Partial<WritePlanStep> = {}): WritePlanStep {
  return {
    kind: 'files',
    changes: [
      { operation: 'create', path: 'src/feature.ts' },
      { operation: 'edit', path: 'README.md' },
    ],
    dependencies: [],
    checkResources: [],
    checkFiles: [],
    checks: '',
    reason: 'implements the feature',
    ...overrides,
  };
}

describe('upstream WritePlan shape (U3 provenance)', () => {
  it('pins the schema version (U3 explicit versioning)', () => {
    expect(PLAN_SCHEMA_VERSION).toBe(1);
  });

  it('carries the upstream kind vocabulary', () => {
    expect(WRITE_PLAN_KINDS).toEqual(['files', 'folder', 'operation', 'read', 'question']);
  });

  it('accepts a valid write step', () => {
    const result = parseWritePlanStep(validStep());
    expect(result.ok).toBe(true);
  });

  it('accepts read and question steps (no changes)', () => {
    expect(parseWritePlanStep(validStep({ kind: 'read', changes: [] })).ok).toBe(true);
    expect(parseWritePlanStep(validStep({ kind: 'question', changes: [] })).ok).toBe(true);
  });

  it('accepts upstream dependency UUIDs', () => {
    const result = parseWritePlanStep(validStep({ dependencies: [STEP_UUID, OTHER_UUID] }));
    expect(result.ok).toBe(true);
  });

  it('rejects non-UUID dependencies', () => {
    const result = parseWritePlanStep(validStep({ dependencies: ['step-1'] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('dependencies');
    }
  });

  it('rejects unknown kinds and operations', () => {
    const badKind = writePlanStepSchema.safeParse({ ...validStep(), kind: 'execute' });
    expect(badKind.success).toBe(false);
    const badOperation = writePlanStepSchema.safeParse({
      ...validStep(),
      changes: [{ operation: 'rename', path: 'a' }],
    });
    expect(badOperation.success).toBe(false);
  });

  it('rejects unknown properties (upstream additionalProperties: false)', () => {
    const result = writePlanStepSchema.safeParse({ ...validStep(), surprise: true });
    expect(result.success).toBe(false);
    const changeExtra = writePlanStepSchema.safeParse({
      ...validStep(),
      changes: [{ operation: 'create', path: 'a', extra: 1 }],
    });
    expect(changeExtra.success).toBe(false);
  });
});

describe('upstream files(in:) semantic guards', () => {
  it('requires a destination for move', () => {
    const result = parseWritePlanStep(
      validStep({ changes: [{ operation: 'move', path: 'a.ts' }] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('move operation requires a destination');
    }
  });

  it('allows destination only for move', () => {
    const result = parseWritePlanStep(
      validStep({ changes: [{ operation: 'create', path: 'a.ts', destination: 'b.ts' }] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('only allowed for move');
    }
    const move = parseWritePlanStep(
      validStep({ changes: [{ operation: 'move', path: 'a.ts', destination: 'b.ts' }] }),
    );
    expect(move.ok).toBe(true);
  });

  it('requires a check description for shared verification resources', () => {
    const withoutChecks = parseWritePlanStep(
      validStep({ checkResources: ['database'], checks: '   ' }),
    );
    expect(withoutChecks.ok).toBe(false);
    if (!withoutChecks.ok) {
      expect(withoutChecks.reason).toContain('check description');
    }
    const withChecks = parseWritePlanStep(
      validStep({ checkResources: ['database'], checkFiles: ['db.ts'], checks: 'run migrations' }),
    );
    expect(withChecks.ok).toBe(true);
    // checkFiles alone also counts as a shared resource.
    const filesOnly = parseWritePlanStep(validStep({ checkFiles: ['db.ts'] }));
    expect(filesOnly.ok).toBe(false);
  });

  it('requires changes for write kinds and forbids them for read/question', () => {
    const emptyWrite = parseWritePlanStep(validStep({ changes: [] }));
    expect(emptyWrite.ok).toBe(false);
    if (!emptyWrite.ok) {
      expect(emptyWrite.reason).toContain('require at least one change');
    }
    const readWithChanges = parseWritePlanStep(
      validStep({ kind: 'read', changes: [{ operation: 'read' as never, path: 'a' }] }),
    );
    // (the cast only exercises the kind gate; the operation itself is
    // caught by the schema first — either way the step is refused)
    expect(readWithChanges.ok).toBe(false);
  });
});

describe('StageFiles path hygiene (shape rules)', () => {
  it('accepts clean relative paths', () => {
    expect(validatePlanPath('src/feature.ts').ok).toBe(true);
    expect(validatePlanPath('nested/dir/file.txt').ok).toBe(true);
  });

  it('rejects empty, newline, NUL and dot-dot paths', () => {
    expect(validatePlanPath('  ').ok).toBe(false);
    expect(validatePlanPath('a\nb').ok).toBe(false);
    expect(validatePlanPath('a\0b').ok).toBe(false);
    const dotDot = validatePlanPath('../outside.ts');
    expect(dotDot.ok).toBe(false);
    if (!dotDot.ok) {
      expect(dotDot.reason).toContain("'..'");
    }
    // Also through a step (change path AND move destination).
    const stepDotDot = parseWritePlanStep(
      validStep({ changes: [{ operation: 'move', path: 'a.ts', destination: '../b.ts' }] }),
    );
    expect(stepDotDot.ok).toBe(false);
  });
});

describe('plan revision record schema', () => {
  function validRevision(): PlanRevisionInput {
    return {
      goal: 'Implement the feature with tests',
      steps: [validStep()],
      roleAssignments: {
        coordinator: 'local-main',
        worker: 'local-main',
        reviewer: 'reviewer-alt',
      },
      readScope: ['src/'],
      commands: [
        {
          id: STEP_UUID,
          executable: 'npm',
          arguments: ['test'],
          workingDirectory: '.',
        },
      ],
    };
  }

  it('accepts a consistent revision', () => {
    const result = parsePlanRevisionInput(validRevision());
    expect(result.ok).toBe(true);
  });

  it('requires goal, steps, role assignments and read scope', () => {
    expect(parsePlanRevisionInput({ ...validRevision(), goal: '' }).ok).toBe(false);
    expect(parsePlanRevisionInput({ ...validRevision(), steps: [] }).ok).toBe(false);
    expect(parsePlanRevisionInput({ ...validRevision(), readScope: undefined }).ok).toBe(false);
    const missingRole = validRevision() as Record<string, unknown>;
    delete missingRole.roleAssignments;
    expect(parsePlanRevisionInput(missingRole).ok).toBe(false);
  });

  it('propagates step semantics through the revision', () => {
    const revision = validRevision();
    revision.steps = [validStep({ changes: [{ operation: 'move', path: 'a.ts' }] })];
    const result = parsePlanRevisionInput(revision);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('move operation requires a destination');
    }
  });

  it('rejects unknown revision properties (strict)', () => {
    expect(parsePlanRevisionInput({ ...validRevision(), extra: 1 }).ok).toBe(false);
  });

  it('rejects commands with non-UUID ids', () => {
    const revision = validRevision();
    revision.commands = [{ id: 'cmd-1', executable: 'npm', arguments: [], workingDirectory: '.' }];
    expect(parsePlanRevisionInput(revision).ok).toBe(false);
  });
});

describe('WriteStageResult (upstream worker stage outcome)', () => {
  it('accepts the upstream state vocabulary', () => {
    for (const state of ['done', 'replan', 'failed', 'blocked']) {
      const result = parseWriteStageResult({ state, answer: 'ok' });
      expect(result.ok, state).toBe(true);
    }
  });

  it('rejects unknown states and extra properties', () => {
    expect(parseWriteStageResult({ state: 'maybe', answer: 'ok' }).ok).toBe(false);
    expect(parseWriteStageResult({ state: 'done', answer: 'ok', extra: 1 }).ok).toBe(false);
    expect(parseWriteStageResult({ state: 'done' }).ok).toBe(false);
  });
});
