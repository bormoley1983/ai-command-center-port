/**
 * Integration checkpoint contract (shared with M1-5).
 *
 * Input: a team ID plus the eligible child candidate IDs.
 * Output: an immutable checkpoint (revision + the exact included
 * candidate set) or a blocked reason. A dependent may start only
 * against a checkpoint validated against this contract.
 */
import { createHash } from 'node:crypto';

export interface CheckpointInput {
  teamId: number;
  eligibleCandidateIds: string[];
}

export interface CheckpointRecord {
  revision: string;
  teamId: number;
  includes: string[];
  immutable: true;
}

export interface CheckpointBlocked {
  status: 'blocked';
  reason: string;
}

export type CheckpointOutcome = CheckpointRecord | CheckpointBlocked;

export interface CheckpointComposer {
  compose(input: CheckpointInput): CheckpointOutcome;
}

/** Validate a composed checkpoint against the request: same team,
 *  non-empty immutable revision, and every required candidate
 *  included. Returns false for any foreign/missing handoff. */
export function validateCheckpoint(
  outcome: CheckpointOutcome,
  input: CheckpointInput,
  requiredCandidateIds: string[],
): outcome is CheckpointRecord {
  if ('status' in outcome && outcome.status === 'blocked') {
    return false;
  }
  const record = outcome as CheckpointRecord;
  if (
    record.immutable !== true ||
    typeof record.revision !== 'string' ||
    record.revision.length === 0
  ) {
    return false;
  }
  if (record.teamId !== input.teamId) {
    return false;
  }
  const included = new Set(record.includes);
  // Exact-set validation: no missing and no extra (ineligible)
  // candidates — the checkpoint must cover exactly the required set.
  return (
    included.size === requiredCandidateIds.length &&
    requiredCandidateIds.every((id) => included.has(id))
  );
}

/** Deterministic fake for M1-4 testing: the revision is a pure
 *  function of the sorted input, so unchanged inputs give the same
 *  checkpoint and no revision churn. */
export class FakeCheckpointComposer implements CheckpointComposer {
  compose(input: CheckpointInput): CheckpointOutcome {
    const includes = [...new Set(input.eligibleCandidateIds)].sort();
    const revision = `ckpt-${createHash('sha256')
      .update(JSON.stringify({ teamId: input.teamId, includes }))
      .digest('hex')
      .slice(0, 16)}`;
    return { revision, teamId: input.teamId, includes, immutable: true };
  }
}
