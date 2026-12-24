/**
 * M1-4 integration checkpoint contract (shared with M1-5).
 *
 * Input: a team ID and the IDs of eligible child candidates.
 * Output: an immutable checkpoint, or a blocked reason. A child is
 * only ready when a checkpoint includes ALL of its predecessors'
 * contributions — child completion alone never satisfies readiness.
 * M1-5 implements real composition; M1-4 tests against this
 * deterministic fake.
 */
export interface CheckpointInput {
  teamId: number;
  eligibleCandidateIds: string[];
}

export interface Checkpoint {
  id: string;
  revision: string;
  teamId: number;
  /** Candidate IDs included, in deterministic (sorted) order. */
  includes: string[];
}

export type CheckpointResult =
  | { status: 'composed'; checkpoint: Checkpoint }
  | { status: 'blocked'; reason: string };

export interface CheckpointComposer {
  compose(input: CheckpointInput): CheckpointResult;
}

/** Deterministic fake composer for M1-4 tests. */
export class FakeCheckpointComposer implements CheckpointComposer {
  private counter = 0;

  compose(input: CheckpointInput): CheckpointResult {
    const includes = [...new Set(input.eligibleCandidateIds)].sort();
    if (includes.length === 0) {
      return { status: 'blocked', reason: 'no eligible child candidates' };
    }
    this.counter += 1;
    return {
      status: 'composed',
      checkpoint: {
        id: `ckpt-${String(input.teamId)}-${String(this.counter)}`,
        revision: `r${String(this.counter)}`,
        teamId: input.teamId,
        includes,
      },
    };
  }
}
