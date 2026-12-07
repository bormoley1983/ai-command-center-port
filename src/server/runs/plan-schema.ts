/**
 * Plan schema (F3, U3 provenance).
 *
 * ADAPTED FROM UPSTREAM: this module ports the WritePlan schema of the
 * upstream ai-command-center application (Sources/WritePlan.swift —
 * `WritePlan`, `WriteStageResult` and the `StageFiles` path-hygiene
 * rules) to TypeScript/zod with explicit versioning, per backlog item
 * U3 ("Adapt source WritePlan schema, reviewer prompts, CLI event
 * cases with explicit versioning; verify current CLI capabilities and
 * retain provenance").
 *
 * Provenance / adaptation record:
 * - Upstream `WritePlan.Kind` (files|folder|operation|read|question)
 *   -> `WRITE_PLAN_KINDS`.
 * - Upstream `WritePlan.Change.Operation` (edit|create|delete|move)
 *   -> `WRITE_CHANGE_OPERATIONS`; `destination` stays optional and
 *   move-only (upstream `files(in:)` throws otherwise).
 * - Upstream `dependencies: [UUID]` -> array of UUID strings
 *   (zod-validated).
 * - Upstream shared-resource rule ("checks must be non-empty OR
 *   checkFiles/checkResources empty" — `files(in:)` first guard) ->
 *   `validateWritePlanStep` returns a typed reason instead of throwing
 *   localized errors.
 * - Upstream `StageFiles` path hygiene (non-empty, no newlines, no NUL,
 *   no `..` segments) -> `validatePlanPath`. The FULL upstream
 *   containment/identity rules (canonical resolution, protected
 *   directories, single-link regular files, existing parents) belong
 *   to the F4 workspace/execution layer and are NOT re-implemented
 *   here — this schema validates SHAPE and plan semantics only.
 * - Upstream `WriteStageResult` (done|replan|failed|blocked + answer)
 *   -> `writeStageResultSchema` (worker stage outcomes; consumed by
 *   F3.4/F4 orchestration).
 * - Upstream error messages are localized (Russian); this port returns
 *   English reasons (the board UI is English per QA).
 *
 * The plan revision record itself (spec: "Schema version, task/run
 * IDs, revision, normalized goal, ordered steps, role/model
 * assignments, read scope, operations with relative paths, optional
 * move destination, dependency IDs, shared verification resources,
 * commands and planned checks") is `planRevisionInputSchema`: steps
 * carry the operations/dependencies/verification resources/checks, the
 * revision adds goal + role/model assignments + read scope + commands.
 * `PLAN_SCHEMA_VERSION` makes the shape explicitly versioned (U3);
 * stored revisions pin the version they were validated against.
 */
import { z } from 'zod';

/** The plan schema version stored revisions are pinned to (U3). */
export const PLAN_SCHEMA_VERSION = 1;

/** Upstream WritePlan.Kind — the plan step kinds. */
export const WRITE_PLAN_KINDS = ['files', 'folder', 'operation', 'read', 'question'] as const;
export type WritePlanKind = (typeof WRITE_PLAN_KINDS)[number];

/** Upstream WritePlan.Change.Operation — the write operations. */
export const WRITE_CHANGE_OPERATIONS = ['edit', 'create', 'delete', 'move'] as const;
export type WriteChangeOperation = (typeof WRITE_CHANGE_OPERATIONS)[number];

/** Plan steps that declare file operations (upstream `files(in:)` callers). */
export const WRITE_KINDS: readonly WritePlanKind[] = ['files', 'folder', 'operation'];

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const writeChangeSchema = z
  .object({
    operation: z.enum(WRITE_CHANGE_OPERATIONS),
    path: z.string().min(1),
    /** Only meaningful (and only allowed) for `move`. */
    destination: z.string().min(1).nullable().optional(),
  })
  .strict();

export const writePlanStepSchema = z
  .object({
    kind: z.enum(WRITE_PLAN_KINDS),
    changes: z.array(writeChangeSchema),
    /** Upstream `[UUID]` — dependency IDs (other steps/tasks). */
    dependencies: z.array(z.string().regex(uuidPattern)),
    /** Shared verification resources (upstream `checkResources`). */
    checkResources: z.array(z.string().min(1)),
    /** Files the checks read (upstream `checkFiles`). */
    checkFiles: z.array(z.string().min(1)),
    /** Planned checks (upstream `checks` — free text). */
    checks: z.string(),
    reason: z.string(),
  })
  .strict();

/** Upstream WriteStageResult — worker stage outcome. */
export const writeStageResultSchema = z
  .object({
    state: z.enum(['done', 'replan', 'failed', 'blocked']),
    answer: z.string(),
  })
  .strict();

/**
 * A planned command (spec: plan revisions carry "commands"; every
 * command still needs a FRESH explicit approval at execution time —
 * spec "Review and approval"/"Workspace and command policy").
 */
export const plannedCommandSchema = z
  .object({
    id: z.string().regex(uuidPattern),
    executable: z.string().min(1),
    arguments: z.array(z.string()),
    /** Working directory RELATIVE to the project root (containment is F4). */
    workingDirectory: z.string().min(1),
    purpose: z.string().optional(),
  })
  .strict();

export const planRevisionInputSchema = z
  .object({
    /** Normalized goal (spec: plan revision record). */
    goal: z.string().min(1),
    /** Ordered steps (the adapted WritePlan entries). */
    steps: z.array(writePlanStepSchema).min(1),
    /** Role/model assignments: every role -> a configured alias. */
    roleAssignments: z
      .object({
        coordinator: z.string().min(1),
        worker: z.string().min(1),
        reviewer: z.string().min(1),
      })
      .strict(),
    /** Read scope paths (relative to the project root). */
    readScope: z.array(z.string().min(1)),
    commands: z.array(plannedCommandSchema),
  })
  .strict();

export type WriteChange = z.infer<typeof writeChangeSchema>;
export type WritePlanStep = z.infer<typeof writePlanStepSchema>;
export type WriteStageResult = z.infer<typeof writeStageResultSchema>;
export type PlannedCommand = z.infer<typeof plannedCommandSchema>;
export type PlanRevisionInput = z.infer<typeof planRevisionInputSchema>;

export type PlanSchemaParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

function issuesToReason(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ');
}

/**
 * Upstream StageFiles path hygiene (shape only — containment/identity
 * checks are the F4 workspace layer): non-empty, no newlines, no NUL
 * bytes, no `..` path segments.
 */
export function validatePlanPath(path: string): PlanSchemaParseResult<string> {
  if (path.trim() === '') {
    return { ok: false, reason: 'path must not be empty' };
  }
  if (/[\n\r]/.test(path)) {
    return { ok: false, reason: `path must not contain newlines: ${path}` };
  }
  if (path.includes('\0')) {
    return { ok: false, reason: `path must not contain NUL bytes: ${path}` };
  }
  if (path.split(/[/\\]/).includes('..')) {
    return { ok: false, reason: `path must not contain '..' segments: ${path}` };
  }
  return { ok: true, value: path };
}

/**
 * Semantic validation of ONE plan step — the upstream `files(in:)`
 * guards that do not belong to the F4 filesystem layer:
 * - `move` requires a destination; a destination is only allowed for
 *   `move` (upstream throws both ways);
 * - shared verification resources require a description of the check
 *   ("checks non-empty OR checkFiles/checkResources empty" — upstream
 *   first guard);
 * - write kinds (files/folder/operation) require at least one change;
 *   read/question steps carry none;
 * - every change path passes the shape hygiene rules.
 */
export function validateWritePlanStep(step: WritePlanStep): PlanSchemaParseResult<WritePlanStep> {
  for (const change of step.changes) {
    if (change.operation === 'move') {
      if (change.destination === undefined || change.destination === null) {
        return { ok: false, reason: `move operation requires a destination: ${change.path}` };
      }
    } else if (change.destination !== undefined && change.destination !== null) {
      return {
        ok: false,
        reason: `destination is only allowed for move operations: ${change.path}`,
      };
    }
    const pathCheck = validatePlanPath(change.path);
    if (!pathCheck.ok) {
      return pathCheck;
    }
    if (change.operation === 'move') {
      const destinationCheck = validatePlanPath(change.destination ?? '');
      if (!destinationCheck.ok) {
        return destinationCheck;
      }
    }
  }
  const hasSharedResources = step.checkFiles.length > 0 || step.checkResources.length > 0;
  if (hasSharedResources && step.checks.trim() === '') {
    return { ok: false, reason: 'shared verification resources require a check description' };
  }
  const isWriteKind = WRITE_KINDS.includes(step.kind);
  if (isWriteKind && step.changes.length === 0) {
    return { ok: false, reason: `${step.kind} steps require at least one change` };
  }
  if (!isWriteKind && step.changes.length > 0) {
    return { ok: false, reason: `${step.kind} steps must not carry changes` };
  }
  return { ok: true, value: step };
}

/** Parse + validate one plan step (schema, then semantics). */
export function parseWritePlanStep(raw: unknown): PlanSchemaParseResult<WritePlanStep> {
  const parsed = writePlanStepSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: issuesToReason(parsed.error) };
  }
  return validateWritePlanStep(parsed.data);
}

/** Parse + validate a plan revision input (schema, then every step). */
export function parsePlanRevisionInput(raw: unknown): PlanSchemaParseResult<PlanRevisionInput> {
  const parsed = planRevisionInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: issuesToReason(parsed.error) };
  }
  for (const step of parsed.data.steps) {
    const stepCheck = validateWritePlanStep(step);
    if (!stepCheck.ok) {
      return stepCheck;
    }
  }
  return { ok: true, value: parsed.data };
}

/** Parse a worker stage result (upstream WriteStageResult). */
export function parseWriteStageResult(raw: unknown): PlanSchemaParseResult<WriteStageResult> {
  const parsed = writeStageResultSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: issuesToReason(parsed.error) };
  }
  return { ok: true, value: parsed.data };
}
