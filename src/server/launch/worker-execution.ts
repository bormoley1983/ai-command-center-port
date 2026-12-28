/**
 * P03 worker execution — goal-specific work produced by the
 * authorized worker role, not by the server copying plan text or
 * auto-gathered hashes forward.
 *
 * When a released run's command walk is exhausted, Resume calls
 * the worker provider role with the frozen (approved) plan, the
 * frozen read scope, and the service-owned inspection evidence
 * (paths + content digests the server itself read). The worker
 * must return goal-specific output:
 *
 * - Analysis plans: a non-empty `analysis` about the goal, with
 *   optional `findings` that must reference inspected paths by
 *   their service-verified digests.
 * - Write plans: a non-empty `changes` list, each entry exactly
 *   matching a change in the frozen plan (operation, path and
 *   destination). The worker cannot invent, drop the operation
 *   type of, or retarget a change.
 *
 * The output is untrusted: malformed JSON, invented changes,
 * findings outside the inspected content, or a provider failure
 * fail closed with 409 and materialize nothing. `materializeWorkerProposal`
 * re-validates the same rules, so a direct caller cannot bypass
 * them.
 */
import { loadProviderSettings } from '../provider/settings.js';
import { callRole, type RoleCallDeps } from '../provider/client.js';
import { RunError } from '../runs/errors.js';
import { listPlanRevisions, type RunDeps } from '../runs/store.js';
import { WRITE_KINDS, type WriteChange } from '../runs/plan-schema.js';
import type { AppDatabase } from '../db/database.js';
import type { WorkerProposalInput } from './worker-proposal.js';

export interface WorkerOutput {
  summary: string;
  analysis?: string;
  findings?: { path: string; digest: string }[];
  changes?: WriteChange[];
}

export interface WorkerExecutionDeps extends RunDeps {
  providerDeps?: RoleCallDeps;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWriteChange(value: unknown): value is WriteChange {
  if (!isRecord(value) || typeof value.path !== 'string' || value.path.length === 0) {
    return false;
  }
  if (
    value.operation !== 'edit' &&
    value.operation !== 'create' &&
    value.operation !== 'delete' &&
    value.operation !== 'move'
  ) {
    return false;
  }
  return value.destination === undefined || typeof value.destination === 'string';
}

function sameChange(a: WriteChange, b: WriteChange): boolean {
  return (
    a.operation === b.operation &&
    a.path === b.path &&
    (a.destination ?? undefined) === (b.destination ?? undefined)
  );
}

export function parseWorkerOutput(
  raw: string,
  frozenChanges: WriteChange[],
  evidence: WorkerProposalInput['serviceEvidence'],
  runId: number,
): WorkerOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RunError(409, `worker output for run ${String(runId)} is not valid JSON`);
  }
  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.summary !== 'string' ||
    parsed.summary.trim() === ''
  ) {
    throw new RunError(409, `worker output for run ${String(runId)} is malformed`);
  }
  const output: WorkerOutput = { summary: parsed.summary };
  if (parsed.analysis !== undefined) {
    if (typeof parsed.analysis !== 'string' || parsed.analysis.trim() === '') {
      throw new RunError(409, `worker output for run ${String(runId)} has an empty analysis`);
    }
    output.analysis = parsed.analysis;
  }
  if (parsed.findings !== undefined) {
    if (
      !Array.isArray(parsed.findings) ||
      parsed.findings.some(
        (f) => !isRecord(f) || typeof f.path !== 'string' || typeof f.digest !== 'string',
      )
    ) {
      throw new RunError(409, `worker output for run ${String(runId)} has malformed findings`);
    }
    output.findings = parsed.findings as { path: string; digest: string }[];
    // Worker findings must cite inspected content by its
    // service-verified digest — never a self-asserted hash.
    for (const finding of output.findings) {
      const idx = (evidence?.inspectedPaths ?? []).indexOf(finding.path);
      if (idx === -1 || (evidence?.contentDigests ?? [])[idx] !== finding.digest) {
        throw new RunError(
          409,
          `worker output for run ${String(runId)} cites content outside the inspected evidence`,
        );
      }
    }
  }
  if (parsed.changes !== undefined) {
    if (!Array.isArray(parsed.changes) || parsed.changes.some((c) => !isWriteChange(c))) {
      throw new RunError(409, `worker output for run ${String(runId)} has malformed changes`);
    }
    output.changes = parsed.changes;
    for (const change of output.changes) {
      if (!frozenChanges.some((frozen) => sameChange(frozen, change))) {
        throw new RunError(
          409,
          `worker output for run ${String(runId)} produced a change outside the frozen plan`,
        );
      }
    }
  }
  if (frozenChanges.length > 0) {
    if ((output.changes ?? []).length === 0) {
      throw new RunError(
        409,
        `worker output for run ${String(runId)} produced no changes for a write plan`,
      );
    }
  } else if (output.analysis === undefined) {
    throw new RunError(
      409,
      `worker output for run ${String(runId)} produced no analysis for an analysis plan`,
    );
  }
  return output;
}

export function workerExecutionSystemPrompt(): string {
  return [
    'You are the WORKER for an approved plan. Return ONLY a JSON object:',
    '{"schemaVersion":1,"summary":"...","analysis":"...","findings":[{"path":"...","digest":"..."}],"changes":[{"operation":"edit|create|delete|move","path":"...","destination":"..."}]}',
    'The "summary" and, for analysis plans, "analysis" are required and must address the goal.',
    'For write plans "changes" is required and every entry must exactly match a change in the frozen plan (operation, path, destination) — never invent or retarget changes.',
    'Findings must cite inspected paths with the digests supplied in the context.',
    'Do not include prose outside the JSON object.',
  ].join('\n');
}

export async function executeWorkerStep(
  app: AppDatabase,
  runId: number,
  input: {
    releaseId: number;
    stepId: string;
    serviceEvidence?: WorkerProposalInput['serviceEvidence'];
  },
  deps: WorkerExecutionDeps,
): Promise<WorkerOutput> {
  const revisions = listPlanRevisions(app, runId).filter((r) => r.frozen);
  const current = revisions.at(-1);
  if (current === undefined) {
    throw new RunError(
      409,
      `worker execution for run ${String(runId)} has no frozen plan revision`,
    );
  }
  const frozenChanges = current.steps
    .filter((step) => (WRITE_KINDS as readonly string[]).includes(step.kind))
    .flatMap((step) => step.changes);
  const settings = loadProviderSettings(app);
  if (settings === null) {
    throw new RunError(409, `worker execution for run ${String(runId)} has no configured provider`);
  }
  const context = JSON.stringify({
    goal: current.goal,
    planRevision: current.revision,
    readScope: current.readScope,
    steps: current.steps.map((step) => ({
      kind: step.kind,
      changes: step.changes,
      checkFiles: step.checkFiles ?? [],
      checks: step.checks,
      reason: step.reason,
    })),
    serviceEvidence: input.serviceEvidence ?? null,
  });
  let content = '';
  try {
    const call = await callRole(
      settings,
      'worker',
      {
        messages: [
          { role: 'system', content: workerExecutionSystemPrompt() },
          { role: 'user', content: context },
        ],
        jsonMode: true,
      },
      deps.providerDeps ?? {},
    );
    content = call.content;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RunError(409, `worker execution for run ${String(runId)} failed: ${reason}`);
  }
  return parseWorkerOutput(content, frozenChanges, input.serviceEvidence, runId);
}
