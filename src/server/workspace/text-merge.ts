/**
 * F6-3 three-way text merge primitives.
 *
 * Plan F6-3: "Present base/current/proposed versions and the conflict
 * reason BEFORE any write... every resolved or rebased output is a NEW
 * immutable proposal." The merge itself never touches the workspace:
 * the three input sides are in-memory buffers that are staged into a
 * FRESH system-temp directory (never a workspace path), merged with
 * `git merge-file -p` via DIRECT arguments (no shell, no user-controlled
 * path interpolation into a command string), and the staging directory
 * is removed in a `finally`.
 *
 * The git environment is exactly `minimalGitEnv()` (snapshot.ts): the
 * caller's `GIT_*` variables, credential helpers, config overrides and
 * prompt settings are NEVER inherited, so a hostile environment cannot
 * redirect the merge or leak credentials into it.
 *
 * A clean automatic merge is NOT pre-approved: the merged bytes are only
 * a SUGGESTION candidate for the resolution flow; conflicted output is
 * returned as marker bytes (never stored as a proposed postimage) with
 * the conflict count, and every outcome still requires a new proposal
 * with F5 verified review + user acceptance.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { minimalGitEnv } from './snapshot.js';

/**
 * Per-side byte cap for merge-eligible text (2 MiB). Matches the F6
 * content-exposure bound: oversize sides are never staged or merged —
 * they classify as `binary` conflicts and need explicit re-proposal.
 */
export const MERGE_INPUT_MAX_BYTES = 2 * 1024 * 1024;

export type MergeInput = {
  base: Buffer | null | undefined;
  live: Buffer | null | undefined;
  proposed: Buffer | null | undefined;
};

export type ConflictClassification =
  'text-merge-eligible' | 'binary' | 'mode-conflict' | 'explicit-intent';

export type ClassifyInput = {
  base: Buffer | null | undefined;
  live: Buffer | null | undefined;
  proposed: Buffer | null | undefined;
  /** Executable-bit observations per side (undefined = unknown). */
  baseExecutable?: boolean | undefined;
  liveExecutable?: boolean | undefined;
  proposedExecutable?: boolean | undefined;
  /** The source operation kind: delete/move are structural conflicts. */
  operationKind: string;
};

export type MergeSpawn = (
  cmd: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
) => { status: number | null; stdout: Buffer; error?: (Error & { code?: string }) | undefined };

export type MergeOutcome =
  | { outcome: 'clean'; merged: Buffer }
  | { outcome: 'conflicted'; merged: Buffer; conflictCount: number }
  | { outcome: 'unavailable'; reason: string };

/**
 * UTF-8 text eligibility: within the byte cap, no NUL byte (binary
 * heuristic — real text files never carry one), and a FATAL UTF-8
 * decode (invalid sequences are rejected, matching the F6-1 policy's
 * fail-closed reading).
 */
export function isEligibleUtf8Text(buffer: Buffer | null | undefined): boolean {
  if (buffer === null || buffer === undefined) {
    return false;
  }
  if (buffer.byteLength > MERGE_INPUT_MAX_BYTES) {
    return false;
  }
  if (buffer.includes(0)) {
    return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Classify a conflict BEFORE any merge attempt.
 *
 * Precedence:
 * 1. Structural operation kinds (`file_delete` / `file_move`) are
 *    `explicit-intent` — the conflict is about the operation, not the
 *    bytes, and must be re-proposed explicitly. This wins even for
 *    binary content.
 * 2. Any ineligible side (binary / oversize / invalid UTF-8) is
 *    `binary`.
 * 3. Divergent executable bits among the OBSERVED sides are
 *    `mode-conflict` (a mode change must never ride an automatic text
 *    merge).
 * 4. Otherwise `text-merge-eligible`.
 */
export function classifyConflict(input: ClassifyInput): ConflictClassification {
  if (input.operationKind === 'file_delete' || input.operationKind === 'file_move') {
    return 'explicit-intent';
  }
  if (
    !isEligibleUtf8Text(input.base) ||
    !isEligibleUtf8Text(input.live) ||
    !isEligibleUtf8Text(input.proposed)
  ) {
    return 'binary';
  }
  const modes = [input.baseExecutable, input.liveExecutable, input.proposedExecutable].filter(
    (value): value is boolean => value !== undefined,
  );
  if (modes.some((value) => value !== modes[0])) {
    return 'mode-conflict';
  }
  return 'text-merge-eligible';
}

function defaultSpawn(
  cmd: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
): { status: number | null; stdout: Buffer; error?: (Error & { code?: string }) | undefined } {
  const result = spawnSync(cmd, [...args], {
    env: options.env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    error: result.error ?? undefined,
  };
}

/**
 * Git availability probe. Returns `{available:false, reason}` on any
 * spawn problem — never throws into callers (the resolution flow turns
 * unavailability into a typed refusal pointing at explicit-replace).
 */
export function gitMergeAvailable(spawnFn: MergeSpawn = defaultSpawn): {
  available: boolean;
  version?: string;
  reason?: string;
} {
  try {
    const result = spawnFn('git', ['--version'], { env: minimalGitEnv() });
    if (result.error || result.status !== 0) {
      return {
        available: false,
        reason: result.error?.code ?? `git --version exited ${String(result.status)}`,
      };
    }
    return { available: true, version: result.stdout.toString('utf8').trim() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { available: false, reason: code ?? (error as Error).message };
  }
}

/**
 * Three-way merge of in-memory buffers.
 *
 * Staging layout (fresh `mkdtemp` under the system temp dir, removed in
 * `finally`): `current` = live side, `base` = merge base, `proposed` =
 * other side. The invocation is `git merge-file -p <current> <base>
 * <proposed>` with DIRECT arguments — no shell — under `minimalGitEnv()`.
 *
 * Exit semantics (git merge-file): 0 = clean; >0 = number of conflicts
 * (marker bytes on stdout, returned as a SUGGESTION only); <0 or a
 * spawn failure = unavailable.
 *
 * Throws when any side is not merge-eligible UTF-8 text (callers must
 * classify first — this function never merges binary/oversize content).
 */
export function mergeThreeWay(inputs: MergeInput, deps: { spawn?: MergeSpawn } = {}): MergeOutcome {
  const spawn = deps.spawn ?? defaultSpawn;
  for (const side of [inputs.base, inputs.live, inputs.proposed]) {
    if (!isEligibleUtf8Text(side)) {
      throw new Error(
        'mergeThreeWay: all three sides must be eligible UTF-8 text within the byte cap',
      );
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'f6-merge-'));
  try {
    const currentPath = join(dir, 'current');
    const basePath = join(dir, 'base');
    const proposedPath = join(dir, 'proposed');
    writeFileSync(currentPath, inputs.live as Buffer);
    writeFileSync(basePath, inputs.base as Buffer);
    writeFileSync(proposedPath, inputs.proposed as Buffer);
    const result = spawn('git', ['merge-file', '-p', currentPath, basePath, proposedPath], {
      env: minimalGitEnv(),
    });
    if (result.error) {
      return { outcome: 'unavailable', reason: result.error.code ?? result.error.message };
    }
    const status = result.status;
    if (status === null) {
      return { outcome: 'unavailable', reason: 'git merge-file did not run (no exit status)' };
    }
    if (status === 0) {
      return { outcome: 'clean', merged: result.stdout };
    }
    if (status > 0) {
      return { outcome: 'conflicted', merged: result.stdout, conflictCount: status };
    }
    return { outcome: 'unavailable', reason: `git merge-file exited ${String(status)}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
