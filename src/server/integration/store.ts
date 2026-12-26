/* eslint-disable @typescript-eslint/no-explicit-any -- DB-row access / koffi FFI interop: row and native-function shapes are untyped at this boundary. */
/**
 * M1-5 combined review and apply.
 *
 * Composition: candidates are immutable records linking child + plan
 * revision + approved base/checkpoint + files + observed checks.
 * Integration folds them in dependency order (stable tie-break on
 * candidate id) into an immutable checkpoint that includes its parent
 * and ordered contributions. Processed candidate IDs are persisted
 * per session, so restart and duplicate delivery resume without a
 * duplicate contribution. Per-file three-way merge compares
 * base/current/candidate; a conflict persists all three versions,
 * affected candidates and blocked descendants, and is resolved only
 * by a separately versioned proposal within the approved scope.
 * A frozen aggregate binds ordered candidate/resolution IDs, final
 * preimages/postimages and a digest in the M0 proposal-contract
 * shape (canonical JSON sha256 over ordered identities, including
 * base digest and resolution history). Verification and a separate
 * read-only review bind to that digest; acceptance requires the
 * exact reviewed digest, expected revision, current passing combined
 * checks and a latest approved review, and apply writes through a
 * durable journal committed before any filesystem write with
 * postimage verification, rollback of verified postimages and
 * uncertain-path blocking. Nothing here writes to the original
 * project except through applyAggregate.
 */
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { canonicalizePath } from '../workspace/identity.js';
import type { CheckpointComposer, CheckpointInput, CheckpointOutcome } from '../team/checkpoint.js';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';

export type Tree = Record<string, string | null>;

export interface CandidateCheck {
  kind: string;
  status: string;
  detail?: string;
}
export interface CandidateInput {
  id: string;
  teamId: number;
  childId: string;
  planRevision: number;
  baseCheckpoint: string;
  files: Tree;
  checks: CandidateCheck[];
  dependsOn?: string[];
}
export interface CandidateRecord extends Omit<CandidateInput, 'dependsOn'> {
  dependsOn: string[];
  digest: string;
  createdAt: string;
}

export interface ConflictRecord {
  id: string;
  sessionId: string;
  relPath: string;
  base: string | null;
  current: string | null;
  candidate: string | null;
  affected: string[];
  blockedDescendants: string[];
  state: string;
}
export type IntegrateOutcome =
  | { status: 'ok'; revision: string; contributions: string[]; tree: Tree }
  | {
      status: 'blocked';
      revision: string;
      contributions: string[];
      tree: Tree;
      conflicts: ConflictRecord[];
    };

export interface AggregateRecord {
  id: string;
  sessionId: string;
  checkpointRevision: string;
  candidateIds: string[];
  resolutionIds: string[];
  preimages: Tree;
  postimages: Tree;
  baseDigest: string;
  digest: string;
  status: string;
  revision: string;
  plan_revision?: number | null;
  required_set_json?: string | null;
  approval_generation?: number | null;
  decisionId?: string | null;
  projectId?: number | null;
}
export interface IntegrationFs {
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
  canonicalRoot?(): string;
}

const now = (): string => new Date().toISOString();
export const hash = (v: unknown): string =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
const parse = <T>(s: string | null, fallback: T): T => (s ? (JSON.parse(s) as T) : fallback);
const canonicalIdentity = (content: string | null): string | null =>
  content === null ? null : hash(content);
const sortedTree = (t: Tree): Tree =>
  Object.fromEntries(Object.entries(t).sort(([a], [b]) => a.localeCompare(b)));
const identities = (t: Tree): { relPath: string; identity: string | null }[] =>
  Object.entries(sortedTree(t)).map(([relPath, content]) => ({
    relPath,
    identity: canonicalIdentity(content),
  }));

export function assertSafePath(path: string): void {
  if (
    !path ||
    path.startsWith('/') ||
    path.startsWith('\\') ||
    /^[A-Za-z]:/.test(path) ||
    path.split(/[\\/]/).some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`unsafe path: ${path}`);
  }
}
function assertTree(tree: Tree, what: string): void {
  for (const [path, content] of Object.entries(tree)) {
    assertSafePath(path);
    if (content !== null && typeof content !== 'string') {
      throw new Error(`${what} value for ${path} must be string or null`);
    }
  }
}

export function registerCandidate(app: AppDatabase, input: CandidateInput): CandidateRecord {
  if (
    !input.id ||
    !input.childId ||
    !Number.isInteger(input.planRevision) ||
    input.planRevision < 0 ||
    !Number.isInteger(input.teamId)
  ) {
    throw new Error(
      'candidate requires id, childId, integer teamId and non-negative integer planRevision',
    );
  }
  assertTree(input.files, 'candidate files');
  for (const dep of input.dependsOn ?? []) {
    if (!dep || dep === input.id) {
      throw new Error(`invalid dependency ${dep} for candidate ${input.id}`);
    }
  }
  const digest = hash({
    ...input,
    files: sortedTree(input.files),
    dependsOn: [...(input.dependsOn ?? [])].sort(),
  });
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ id: string }>('SELECT id FROM integration_candidates WHERE id = ?')
      .get(input.id);
    if (existing) {
      throw new Error(`candidate ${input.id} already registered; candidates are immutable`);
    }
    const createdAt = now();
    app
      .statement(
        `INSERT INTO integration_candidates
      (id, team_id, child_id, plan_revision, base_checkpoint, digest, files_json, checks_json, depends_on_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.teamId,
        input.childId,
        input.planRevision,
        input.baseCheckpoint,
        digest,
        JSON.stringify(sortedTree(input.files)),
        JSON.stringify(input.checks),
        JSON.stringify(input.dependsOn ?? []),
        createdAt,
      );
    return { ...input, dependsOn: input.dependsOn ?? [], digest, createdAt };
  });
}

function listCandidates(app: AppDatabase, teamId: number): CandidateRecord[] {
  return app
    .statement<any>('SELECT * FROM integration_candidates WHERE team_id = ? ORDER BY id')
    .all(teamId)
    .map((r: any) => ({
      id: r.id,
      teamId: r.team_id,
      childId: r.child_id,
      planRevision: r.plan_revision,
      baseCheckpoint: r.base_checkpoint,
      digest: r.digest,
      files: parse<Tree>(r.files_json, {}),
      checks: parse<CandidateCheck[]>(r.checks_json, []),
      dependsOn: parse<string[]>(r.depends_on_json, []),
      createdAt: r.created_at,
    }));
}

interface Hunk {
  pre: number;
  aMid: string[];
  bMid: string[];
}
function hunks(a: string, b: string): Hunk {
  const al = a.split('\n'),
    bl = b.split('\n');
  let pre = 0;
  while (pre < al.length && pre < bl.length && al[pre] === bl[pre]) {
    pre++;
  }
  let suf = 0;
  while (
    suf < al.length - pre &&
    suf < bl.length - pre &&
    al[al.length - 1 - suf] === bl[bl.length - 1 - suf]
  ) {
    suf++;
  }
  return { pre, aMid: al.slice(pre, al.length - suf), bMid: bl.slice(pre, bl.length - suf) };
}

/** Line-level three-way merge. Disjoint edits merge; overlapping edits,
 *  two insertions at the same gap, and an insertion at the boundary of
 *  a non-insertion edit are ambiguous and conflict. */
export function mergeThreeWayText(base: string, current: string, candidate: string): string | null {
  if (candidate === base) {
    return current;
  }
  if (current === base) {
    return candidate;
  }
  if (candidate === current) {
    return current;
  }
  const hCur = hunks(base, current),
    hCand = hunks(base, candidate);
  const curEnd = hCur.pre + hCur.aMid.length,
    candEnd = hCand.pre + hCand.aMid.length;
  const curIns = hCur.aMid.length === 0,
    candIns = hCand.aMid.length === 0;
  if (curIns && candIns && hCur.pre === hCand.pre) {
    return null;
  } // same-gap insertions
  if (curIns && hCand.pre <= hCur.pre && hCur.pre < candEnd) {
    return null;
  } // insertion inside/at start of edit
  if (candIns && hCur.pre <= hCand.pre && hCand.pre < curEnd) {
    return null;
  }
  if (hCand.pre < curEnd && hCur.pre < candEnd) {
    return null;
  }
  const first = hCand.pre < hCur.pre ? hCand : hCur;
  const second = hCand.pre < hCur.pre ? hCur : hCand;
  const firstMid = first === hCand ? hCand.bMid : hCur.bMid;
  const secondMid = second === hCand ? hCand.bMid : hCur.bMid;
  const baseLines = base.split('\n');
  return [
    ...baseLines.slice(0, first.pre),
    ...firstMid,
    ...baseLines.slice(first.pre + first.aMid.length, second.pre),
    ...secondMid,
    ...baseLines.slice(second.pre + second.aMid.length),
  ].join('\n');
}

type MergeResult = { kind: 'value'; value: string | null } | { kind: 'conflict' };
function mergeFile(
  base: string | null,
  current: string | null,
  candidate: string | null,
): MergeResult {
  if (candidate === base) {
    return { kind: 'value', value: current };
  }
  if (current === base || candidate === current) {
    return { kind: 'value', value: candidate };
  }
  if (base === null || current === null || candidate === null) {
    return { kind: 'conflict' };
  }
  const merged = mergeThreeWayText(base, current, candidate);
  return merged === null ? { kind: 'conflict' } : { kind: 'value', value: merged };
}

function descendantsOf(candidates: CandidateRecord[], id: string): string[] {
  const out: string[] = [];
  let frontier = [id];
  while (frontier.length) {
    const next: string[] = [];
    for (const c of candidates) {
      if (c.dependsOn.some((d) => frontier.includes(d)) && !out.includes(c.id) && c.id !== id) {
        out.push(c.id);
        next.push(c.id);
      }
    }
    frontier = next;
  }
  return out.sort();
}

export interface IntegrateInput {
  sessionId: string;
  teamId: number;
  base: Tree;
  current: Tree;
  parentRevision: string;
  stopAfter?: number;
  planRevision?: number;
  candidateIds?: string[];
  enforcePredecessor?: boolean;
}

function orderCandidates(candidates: CandidateRecord[], input: IntegrateInput): CandidateRecord[] {
  const eligible = input.candidateIds
    ? candidates.filter((c) => input.candidateIds!.includes(c.id))
    : candidates;
  if (input.planRevision !== undefined) {
    for (const c of eligible) {
      if (c.planRevision !== input.planRevision) {
        throw new Error(
          `candidate ${c.id} plan revision ${c.planRevision} does not match requested ${input.planRevision}`,
        );
      }
    }
  }

  if (input.candidateIds) {
    const missing = input.candidateIds.filter((id) => !eligible.some((c) => c.id === id));
    if (missing.length) {
      throw new Error(`unknown candidate ids: ${missing.join(', ')}`);
    }
  }
  const byId = new Map(eligible.map((c) => [c.id, c]));
  for (const c of eligible) {
    for (const dep of c.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`candidate ${c.id} depends on unknown or ineligible candidate ${dep}`);
      }
    }
  }
  const ordered: CandidateRecord[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (c: CandidateRecord): void => {
    if (state.get(c.id) === 'done') {
      return;
    }
    if (state.get(c.id) === 'visiting') {
      throw new Error(`dependency cycle involving candidate ${c.id}`);
    }
    state.set(c.id, 'visiting');
    for (const dep of [...c.dependsOn].sort()) {
      visit(byId.get(dep)!);
    }
    state.set(c.id, 'done');
    ordered.push(c);
  };
  for (const c of [...eligible].sort((a, b) => a.id.localeCompare(b.id))) {
    visit(c);
  }
  return ordered;
}

export function integrateCandidates(app: AppDatabase, input: IntegrateInput): IntegrateOutcome {
  assertTree(input.base, 'base');
  assertTree(input.current, 'current');
  return withWriteTransaction(app, () => {
    const candidates = listCandidates(app, input.teamId);
    const ordered = orderCandidates(candidates, input);
    if (input.enforcePredecessor) {
      // Scheduler-facing path: a candidate's recorded base checkpoint must
      // be the integration parent (or a previously recorded checkpoint for
      // this session); composing a child against a predecessor it never
      // recorded is stale.
      for (const c of ordered) {
        if (
          c.baseCheckpoint !== input.parentRevision &&
          !app
            .statement<{ revision: string }>(
              'SELECT revision FROM integration_checkpoints WHERE revision = ? AND session_id = ?',
            )
            .get(c.baseCheckpoint, input.sessionId)
        ) {
          throw new Error(
            `candidate ${c.id} records base checkpoint ${c.baseCheckpoint}, not the integration parent ${input.parentRevision}`,
          );
        }
      }
    }
    // Input digest: the processed journal is keyed by this, so a changed
    // parent, base, current tree, plan revision or candidate set recomputes
    // instead of replaying a stale checkpoint under an old revision.
    // Resolutions are resolved here (before the digest) so the processed
    // journal is bound to the consumed resolution sequence: resolving a
    // conflict recomputes instead of replaying a pre-resolution tree.
    const resolutionIdentities: {
      id: string;
      conflictId: string;
      version: number;
      digest: string;
    }[] = [];
    for (const r of app
      .statement<any>(
        `SELECT * FROM integration_resolutions WHERE session_id = ? ORDER BY version, id`,
      )
      .all(input.sessionId)) {
      resolutionIdentities.push({
        id: r.id,
        conflictId: r.conflict_id,
        version: r.version,
        digest: r.digest,
      });
    }
    const inputDigest = hash({
      sessionId: input.sessionId,
      parentRevision: input.parentRevision,
      base: identities(input.base),
      current: identities(input.current),
      planRevision: input.planRevision ?? null,
      candidateIds: [...(input.candidateIds ?? ordered.map((c) => c.id))].sort(),
      candidateDigests: ordered.map((c) => [c.id, c.digest]),
      resolutions: resolutionIdentities,
    });
    // Resolutions apply only to the candidate(s) named in their conflict's
    // affected set, and only when the recorded conflict base still matches
    // the integration base; a changed base invalidates them. A resolution
    // for A/B never substitutes content for a later candidate C.
    interface BoundResolution {
      id: string;
      affected: string[];
      files: Tree;
      conflictCurrent: string | null;
      conflictBase: string | null;
    }
    const resolutionsByPath = new Map<string, BoundResolution[]>();
    const resolutionRows = app
      .statement<any>(`SELECT * FROM integration_resolutions WHERE session_id = ? ORDER BY version`)
      .all(input.sessionId);
    for (const r of resolutionRows) {
      const conflict = app
        .statement<any>(
          'SELECT base_json, current_json, affected_json FROM integration_conflicts WHERE id = ?',
        )
        .get(r.conflict_id);
      if (!conflict) {
        continue;
      }
      const files = parse<Tree>(r.files_json, {});
      // The recorded base is checked per candidate at application time
      // against that candidate's actual predecessor tree, so a changed
      // predecessor invalidates the resolution even when the global base
      // and current still match. The recorded current is checked
      // against the running tree there as well.
      for (const [path, content] of Object.entries(files)) {
        const list = resolutionsByPath.get(path) ?? [];
        list.push({
          id: r.id,
          affected: parse<string[]>(conflict.affected_json, []),
          files: { [path]: content },
          conflictCurrent: parse<string | null>(conflict.current_json, null),
          conflictBase: parse<string | null>(conflict.base_json, null),
        });
        resolutionsByPath.set(path, list);
      }
    }
    const processed = new Map(
      app
        .statement<{ candidate_id: string; checkpoint_revision: string }>(
          'SELECT candidate_id, checkpoint_revision FROM integration_processed WHERE session_id = ? AND input_digest = ?',
        )
        .all(input.sessionId, inputDigest)
        .map((r) => [r.candidate_id, r.checkpoint_revision] as const),
    );
    let tree: Tree = { ...input.current };
    let revision = input.parentRevision;
    let stopped = false;
    const consumedResolutionIds: string[] = [];
    const contributions: string[] = [];
    const conflicts: ConflictRecord[] = [];
    const blocked = new Set<string>();

    for (const c of ordered) {
      if (blocked.has(c.id)) {
        continue;
      }
      if (input.stopAfter !== undefined && contributions.length >= input.stopAfter) {
        stopped = true;
        break;
      }
      const next: Tree = { ...tree };
      let conflict: ConflictRecord | null = null;
      // Merge against this candidate's actual recorded predecessor tree
      // when it differs from the integration parent: a child reverting a
      // predecessor edit must conflict, not be treated as unchanged
      // against the global base.
      let candidateBase: Tree = input.base;
      if (c.baseCheckpoint !== input.parentRevision) {
        const pred = app
          .statement<{ tree_json: string }>(
            'SELECT tree_json FROM integration_checkpoints WHERE revision = ? AND session_id = ?',
          )
          .get(c.baseCheckpoint, input.sessionId);
        if (pred) {
          candidateBase = parse<Tree>(pred.tree_json, {});
        }
      }
      for (const [path, rawVal] of Object.entries(c.files)) {
        const bound = (resolutionsByPath.get(path) ?? []).find(
          (r) =>
            r.affected.includes(c.id) &&
            r.conflictCurrent === (next[path] ?? null) &&
            r.conflictBase === (candidateBase[path] ?? null),
        );
        if (bound) {
          // a bound resolution is authoritative final content for its conflict
          if (!consumedResolutionIds.includes(bound.id)) {
            consumedResolutionIds.push(bound.id);
          }
          const resVal = bound.files[path]!;
          if (resVal === null) {
            delete next[path];
          } else {
            next[path] = resVal;
          }
          continue;
        }
        const merged = mergeFile(candidateBase[path] ?? null, next[path] ?? null, rawVal);
        if (merged.kind === 'conflict') {
          // Persist the candidate's actual predecessor value, not the
          // global integration base, so the recorded three-way state is
          // the one the merge actually compared.
          const baseV = candidateBase[path] ?? null,
            currentV = next[path] ?? null;
          const existing = app
            .statement<any>(
              `SELECT * FROM integration_conflicts WHERE session_id = ? AND rel_path = ? AND base_json = ? AND current_json = ? AND candidate_json = ? AND candidate_id = ?`,
            )
            .get(
              input.sessionId,
              path,
              JSON.stringify(baseV),
              JSON.stringify(currentV),
              JSON.stringify(rawVal),
              c.id,
            );
          if (existing) {
            conflict = {
              id: existing.id,
              sessionId: input.sessionId,
              relPath: path,
              base: baseV,
              current: currentV,
              candidate: rawVal,
              affected: parse<string[]>(existing.affected_json, [c.id]),
              blockedDescendants: parse<string[]>(existing.blocked_descendants_json, []),
              state: existing.state,
            };
          } else {
            const id = randomUUID();
            conflict = {
              id,
              sessionId: input.sessionId,
              relPath: path,
              base: baseV,
              current: currentV,
              candidate: rawVal,
              affected: [c.id],
              blockedDescendants: descendantsOf(ordered, c.id),
              state: 'open',
            };
            app
              .statement(
                `INSERT INTO integration_conflicts
              (id, session_id, rel_path, base_json, current_json, candidate_json, affected_json, blocked_descendants_json, state, candidate_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
              )
              .run(
                id,
                input.sessionId,
                path,
                JSON.stringify(conflict.base),
                JSON.stringify(conflict.current),
                JSON.stringify(conflict.candidate),
                JSON.stringify(conflict.affected),
                JSON.stringify(conflict.blockedDescendants),
                c.id,
                now(),
              );
          }
          break;
        }
        if (merged.value === null) {
          delete next[path];
        } else {
          next[path] = merged.value;
        }
      }
      if (conflict) {
        conflicts.push(conflict);
        for (const d of conflict.blockedDescendants) {
          blocked.add(d);
        }
        continue;
      }
      tree = next;
      revision =
        processed.get(c.id) ??
        hash({
          sessionId: input.sessionId,
          parent: revision,
          candidate: c.id,
          tree: sortedTree(tree),
        });
      contributions.push(c.id);
      app
        .statement(
          `INSERT OR REPLACE INTO integration_processed (session_id, candidate_id, checkpoint_revision, input_digest, created_at)
        VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.sessionId, c.id, revision, inputDigest, now());
      app
        .statement(
          `INSERT OR IGNORE INTO integration_checkpoints (revision, session_id, parent_revision, contributions_json, tree_json, complete, required_json, base_digest, consumed_json, created_at)
        VALUES (?, ?, ?, ?, ?, 0, '[]', '', '[]', ?)`,
        )
        .run(
          revision,
          input.sessionId,
          input.parentRevision,
          JSON.stringify(contributions),
          JSON.stringify(sortedTree(tree)),
          now(),
        );
    }
    // Persist the final composition as a checkpoint row so a later freeze
    // binds the actual tree, even when every candidate replayed from the
    // processed journal (no new revision was computed in this pass).
    // Completion markers: complete only when every ordered candidate was
    // consumed with no conflict and no stopAfter interruption.
    // A checkpoint is complete only when every candidate registered for
    // the team was consumed, with no conflict and no stopAfter
    // interruption: composing a caller-selected subset is a prefix,
    // never a freezable final checkpoint. Checkpoints are immutable —
    // an existing revision is never rewritten.
    const complete =
      contributions.length > 0 &&
      !stopped &&
      !conflicts.length &&
      contributions.length === candidates.length &&
      contributions.length === ordered.length;
    if (!contributions.length) {
      // Zero-contribution pass: reuse the parent revision without
      // creating or rewriting any checkpoint row, so the parent's
      // completion markers stay immutable.
      return conflicts.length
        ? { status: 'blocked', revision, contributions, tree, conflicts }
        : { status: 'ok', revision, contributions, tree };
    }
    const finalRow = {
      revision,
      sessionId: input.sessionId,
      parentRevision: input.parentRevision,
      contributions: contributions,
      tree: sortedTree(tree),
      complete: complete ? 1 : 0,
      required: ordered.map((c) => c.id),
      baseDigest: hash(identities(input.base)),
      consumed: consumedResolutionIds,
    };
    app
      .statement(
        `INSERT OR IGNORE INTO integration_checkpoints (revision, session_id, parent_revision, contributions_json, tree_json, complete, required_json, base_digest, consumed_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        finalRow.revision,
        finalRow.sessionId,
        finalRow.parentRevision,
        JSON.stringify(finalRow.contributions),
        JSON.stringify(finalRow.tree),
        finalRow.complete,
        JSON.stringify(finalRow.required),
        finalRow.baseDigest,
        JSON.stringify(finalRow.consumed),
        now(),
      );
    // The per-candidate insert may already have created this revision as
    // a prefix row. Refine its completion markers only when the stored
    // tree and contributions are exactly this composition; a different
    // composition under the same revision is never rewritten.
    app
      .statement(
        `UPDATE integration_checkpoints SET complete = ?, required_json = ?, base_digest = ?, consumed_json = ?
      WHERE revision = ? AND tree_json = ? AND contributions_json = ?`,
      )
      .run(
        finalRow.complete,
        JSON.stringify(finalRow.required),
        finalRow.baseDigest,
        JSON.stringify(finalRow.consumed),
        finalRow.revision,
        JSON.stringify(finalRow.tree),
        JSON.stringify(finalRow.contributions),
      );
    if (complete) {
      app
        .statement(
          `INSERT OR REPLACE INTO integration_session_heads (session_id, revision, required_json, plan_revision, updated_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          finalRow.revision,
          JSON.stringify(finalRow.required),
          input.planRevision ?? null,
          now(),
        );
    }
    return conflicts.length
      ? { status: 'blocked', revision, contributions, tree, conflicts }
      : { status: 'ok', revision, contributions, tree };
  });
}

/** Scheduler-facing composer contract: compose(input) -> checkpoint outcome. */
export function composeCheckpoint(app: AppDatabase, input: IntegrateInput): IntegrateOutcome {
  return integrateCandidates(app, input);
}

/** Record the integration context the scheduler-facing composer needs. */
export function setTeamContext(
  app: AppDatabase,
  input: {
    teamId: number;
    sessionId: string;
    base: Tree;
    current: Tree;
    parentRevision: string;
    planRevision?: number;
  },
): void {
  assertTree(input.base, 'base');
  assertTree(input.current, 'current');
  withWriteTransaction(app, () =>
    app
      .statement(
        `INSERT OR REPLACE INTO integration_team_context
    (team_id, session_id, base_json, current_json, parent_revision, plan_revision, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.teamId,
        input.sessionId,
        JSON.stringify(input.base),
        JSON.stringify(input.current),
        input.parentRevision,
        input.planRevision ?? null,
        now(),
      ),
  );
}

/** CheckpointComposer adapter for the M1-4 scheduler: composes only the
 *  eligible candidates from the recorded team context and returns a
 *  CheckpointRecord only when the checkpoint includes exactly that set.
 *  Blocked integration or a missing context yields a blocked outcome, so
 *  the scheduler waits instead of launching against a partial set. */
export class DatabaseCheckpointComposer implements CheckpointComposer {
  constructor(private readonly app: AppDatabase) {}
  compose(input: CheckpointInput): CheckpointOutcome {
    const ctx = this.app
      .statement<any>('SELECT * FROM integration_team_context WHERE team_id = ?')
      .get(input.teamId);
    if (!ctx) {
      return { status: 'blocked', reason: `no integration context for team ${input.teamId}` };
    }
    const outcome = integrateCandidates(this.app, {
      sessionId: ctx.session_id,
      teamId: input.teamId,
      base: parse<Tree>(ctx.base_json, {}),
      current: parse<Tree>(ctx.current_json, {}),
      parentRevision: ctx.parent_revision,
      planRevision: ctx.plan_revision === null ? undefined : ctx.plan_revision,
      candidateIds: input.eligibleCandidateIds,
      enforcePredecessor: true,
    });
    if (outcome.status === 'blocked') {
      return { status: 'blocked', reason: 'integration blocked by conflict' };
    }
    return {
      revision: outcome.revision,
      teamId: input.teamId,
      includes: outcome.contributions,
      immutable: true,
    };
  }
}

export function createResolution(
  app: AppDatabase,
  input: {
    conflictId: string;
    sessionId: string;
    files: Tree;
    approvedScope: string[];
  },
): { id: string; version: number; digest: string } {
  assertTree(input.files, 'resolution files');
  if (!Object.keys(input.files).length) {
    throw new Error('resolution must contain at least one file');
  }
  return withWriteTransaction(app, () => {
    const row = app
      .statement<{ id: string; session_id: string; state: string; rel_path: string }>(
        'SELECT id, session_id, state, rel_path FROM integration_conflicts WHERE id = ?',
      )
      .get(input.conflictId);
    if (row?.session_id !== input.sessionId) {
      throw new Error(`conflict ${input.conflictId} not found`);
    }
    if (row.state !== 'open') {
      throw new Error(
        `conflict ${input.conflictId} is ${row.state}; only open conflicts can be resolved`,
      );
    }
    for (const path of Object.keys(input.files)) {
      if (!input.approvedScope.some((s) => path === s || path.startsWith(`${s}/`))) {
        throw new Error(`resolution path ${path} is outside the approved scope`);
      }
      if (path !== row.rel_path) {
        throw new Error(`resolution path ${path} does not match conflict path ${row.rel_path}`);
      }
    }
    const version =
      (app
        .statement<{ n: number }>(
          'SELECT COUNT(*) AS n FROM integration_resolutions WHERE conflict_id = ?',
        )
        .get(input.conflictId)?.n ?? 0) + 1;
    const id = randomUUID();
    const digest = hash({ conflictId: input.conflictId, version, files: input.files });
    app
      .statement(
        `INSERT INTO integration_resolutions (id, conflict_id, session_id, version, files_json, digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.conflictId,
        input.sessionId,
        version,
        JSON.stringify(input.files),
        digest,
        now(),
      );
    app
      .statement("UPDATE integration_conflicts SET state = 'resolved' WHERE id = ?")
      .run(input.conflictId);
    // Descendant recorded bases are stale; processed rows are keyed by
    // input digest, so re-integration recomputes instead of replaying a
    // cached revision. Rows for this session's older digests are retained
    // as audit history (they can never match a new input digest).
    return { id, version, digest };
  });
}

function getAggregateRow(app: AppDatabase, id: string): any {
  const row = app.statement<any>('SELECT * FROM integration_aggregates WHERE id = ?').get(id);
  if (!row) {
    throw new Error(`aggregate ${id} not found`);
  }
  return row;
}
export function getAggregate(app: AppDatabase, id: string): AggregateRecord {
  const r = getAggregateRow(app, id);
  return {
    id: r.id,
    sessionId: r.session_id,
    checkpointRevision: r.checkpoint_revision,
    candidateIds: parse<string[]>(r.candidate_ids_json, []),
    resolutionIds: parse<string[]>(r.resolution_ids_json, []),
    preimages: parse<Tree>(r.preimages_json, {}),
    postimages: parse<Tree>(r.postimages_json, {}),
    baseDigest: r.base_digest,
    digest: r.digest,
    status: r.status,
    revision: r.revision,
    plan_revision: (r as any).plan_revision ?? null,
    required_set_json: (r as any).required_set_json ?? null,
    approval_generation: (r as any).approval_generation ?? null,
    decisionId: (r as any).decision_id ?? null,
    projectId: (r as any).project_id ?? null,
  };
}

export function freezeAggregate(
  app: AppDatabase,
  input: {
    sessionId: string;
    checkpointRevision: string;
    base: Tree;
    fs?: IntegrationFs;
    teamId?: number;
    projectId: number;
  },
): AggregateRecord {
  assertTree(input.base, 'base');
  if (!input.projectId) {
    throw new Error(
      'freezeAggregate requires a projectId: aggregates are bound to a registered project at freeze',
    );
  }
  if (!app.statement('SELECT id FROM projects WHERE id = ?').get(input.projectId)) {
    throw new Error(`project ${input.projectId} not found`);
  }
  return withWriteTransaction(app, () => {
    if (input.fs) {
      reconcileInterruptedApplies(app, input.fs);
    }
    const ckpt = app
      .statement<any>(
        'SELECT session_id, contributions_json, tree_json, complete, required_json, base_digest, consumed_json FROM integration_checkpoints WHERE revision = ?',
      )
      .get(input.checkpointRevision);
    if (!ckpt) {
      throw new Error(`checkpoint ${input.checkpointRevision} not found`);
    }
    if (ckpt.session_id !== input.sessionId) {
      throw new Error(
        `checkpoint ${input.checkpointRevision} belongs to session ${ckpt.session_id}, not ${input.sessionId}`,
      );
    }
    const open =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_conflicts WHERE session_id = ? AND state = 'open'",
        )
        .get(input.sessionId)?.n ?? 0;
    if (open) {
      throw new Error(
        `session ${input.sessionId} has ${open} open conflict(s); freeze requires a complete checkpoint`,
      );
    }
    if (!ckpt.complete) {
      throw new Error(
        `checkpoint ${input.checkpointRevision} is incomplete; freeze requires a complete composition`,
      );
    }
    const head = app
      .statement<{ revision: string; required_json: string }>(
        'SELECT revision, required_json FROM integration_session_heads WHERE session_id = ?',
      )
      .get(input.sessionId);
    if (head && head.revision !== input.checkpointRevision) {
      throw new Error(
        `checkpoint ${input.checkpointRevision} is not the current head for session ${input.sessionId} (head ${head.revision}); freeze requires the active head`,
      );
    }
    {
      // The team is derived from the checkpoint's own candidates, not
      // trusted from the caller: a freeze without the team still
      // validates the required set against live registrations.
      const teamIds = app
        .statement<{ team_id: number }>(
          'SELECT DISTINCT team_id FROM integration_candidates WHERE id IN (SELECT value FROM json_each(?))',
        )
        .all(JSON.stringify(parse<string[]>(ckpt.contributions_json, [])))
        .map((r) => r.team_id);
      if (teamIds.length !== 1) {
        throw new Error(
          `checkpoint ${input.checkpointRevision} contributions do not belong to exactly one team`,
        );
      }
      const registered = app
        .statement<{ id: string }>(
          'SELECT id FROM integration_candidates WHERE team_id = ? ORDER BY id',
        )
        .all(teamIds[0])
        .map((r) => r.id);
      const planRevs = new Set(
        app
          .statement<{ plan_revision: number }>(
            'SELECT DISTINCT plan_revision FROM integration_candidates WHERE id IN (SELECT value FROM json_each(?))',
          )
          .all(JSON.stringify(parse<string[]>(ckpt.contributions_json, [])))
          .map((r) => r.plan_revision),
      );
      if (planRevs.size !== 1) {
        throw new Error(
          `checkpoint ${input.checkpointRevision} candidates do not share exactly one plan revision`,
        );
      }
      const required = parse<string[]>(ckpt.required_json, []);
      if (JSON.stringify([...required].sort()) !== JSON.stringify(registered)) {
        throw new Error(
          `checkpoint ${input.checkpointRevision} required set does not match the current registered candidate set for team ${teamIds[0]}`,
        );
      }
    }
    if (ckpt.base_digest && ckpt.base_digest !== hash(identities(input.base))) {
      throw new Error(
        `freeze base does not match checkpoint ${input.checkpointRevision} base identity`,
      );
    }
    const candidateIds = parse<string[]>(ckpt.contributions_json, []);
    if (!candidateIds.length) {
      throw new Error('cannot freeze an empty checkpoint');
    }
    if (JSON.stringify(candidateIds) !== JSON.stringify(parse<string[]>(ckpt.required_json, []))) {
      throw new Error(
        `checkpoint ${input.checkpointRevision} contributions do not cover the required candidate set`,
      );
    }
    const inFlight =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_apply_operations WHERE state IN ('in-progress', 'uncertain')",
        )
        .get()?.n ?? 0;
    if (inFlight) {
      throw new Error(
        `there are ${inFlight} in-flight apply operation(s); freeze is serialized with apply`,
      );
    }
    const tree = parse<Tree>(ckpt.tree_json, {});
    const preimages: Tree = {};
    const postimages: Tree = {};
    for (const path of new Set([...Object.keys(input.base), ...Object.keys(tree)])) {
      const b = input.base[path] ?? null,
        p = tree[path] ?? null;
      if (b !== p) {
        preimages[path] = b;
        postimages[path] = p;
      }
    }
    const baseDigest = hash(identities(input.base));
    const candidateDigests = candidateIds.map((id) => {
      const row = app
        .statement<{ digest: string; plan_revision: number }>(
          'SELECT digest, plan_revision FROM integration_candidates WHERE id = ?',
        )
        .get(id);
      if (!row) {
        throw new Error(`candidate ${id} in checkpoint not found`);
      }
      return { id, digest: row.digest };
    });
    const planRevs = new Set(
      candidateIds.map(
        (id) =>
          app
            .statement<{ plan_revision: number }>(
              'SELECT plan_revision FROM integration_candidates WHERE id = ?',
            )
            .get(id)?.plan_revision,
      ),
    );
    if (planRevs.size !== 1) {
      throw new Error(
        `frozen checkpoint candidates must share exactly one plan revision, got ${[...planRevs].join(', ')}`,
      );
    }
    const required = [...new Set(candidateIds)].sort();
    // Only resolutions actually consumed by this checkpoint's fold, in
    // application order, belong to this aggregate.
    const resolutionIds = parse<string[]>(ckpt.consumed_json ?? '[]', []);
    // M0 proposal-contract shape: canonical sha256 over ordered
    // candidate/resolution identities, base digest, and ordered
    // preimage/postimage identities.
    const digest = hash({
      sessionId: input.sessionId,
      checkpointRevision: input.checkpointRevision,
      baseDigest,
      candidateDigests,
      resolutionIds,
      preimages: identities(preimages),
      postimages: identities(postimages),
    });
    // A freeze is only meaningful under an independently created,
    // authorized plan approval. Freeze never manufactures its own
    // approval; a missing or revoked approval blocks the freeze.
    let approvalGeneration: number | undefined;
    const freezeTeam = app
      .statement<{ team_id: number }>('SELECT team_id FROM integration_candidates WHERE id = ?')
      .get(candidateIds[0]);
    if (freezeTeam) {
      const planRev = [...planRevs][0] as number;
      const approval = app
        .statement<{ state: string; generation: number }>(
          'SELECT state, generation FROM integration_plan_approvals WHERE team_id = ? AND plan_revision = ?',
        )
        .get(freezeTeam.team_id, planRev);
      if (approval?.state !== 'active') {
        throw new Error(
          `freeze requires an active plan approval for team ${freezeTeam.team_id} plan revision ${planRev}`,
        );
      }
      approvalGeneration = approval.generation;
    }
    if (input.projectId !== undefined) {
      const proj = app.statement('SELECT id FROM projects WHERE id = ?').get(input.projectId);
      if (!proj) {
        throw new Error(
          `freeze requires a registered projectId (project ${input.projectId} not found)`,
        );
      }
    }
    const id = randomUUID();
    const revision = hash({ digest, candidateIds, resolutionIds });
    app
      .statement(
        `INSERT INTO integration_aggregates
      (id, session_id, checkpoint_revision, candidate_ids_json, resolution_ids_json, preimages_json, postimages_json,
       base_digest, digest, status, revision, plan_revision, required_set_json, approval_generation, project_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'frozen', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.checkpointRevision,
        JSON.stringify(candidateIds),
        JSON.stringify(resolutionIds),
        JSON.stringify(preimages),
        JSON.stringify(postimages),
        baseDigest,
        digest,
        revision,
        [...planRevs][0] as number,
        JSON.stringify([...required].sort()),
        approvalGeneration ?? null,
        input.projectId ?? null,
        now(),
        now(),
      );
    // A new freeze supersedes earlier unapplied aggregates for the same
    // session: their digest no longer represents the current combined
    // bytes, so they must not remain acceptable/applicable.
    app
      .statement(
        `UPDATE integration_aggregates SET status = 'superseded', updated_at = ?
      WHERE session_id = ? AND id != ? AND digest != ? AND status IN ('frozen', 'accepted')`,
      )
      .run(now(), input.sessionId, id, digest);
    return getAggregate(app, id);
  });
}

/** Persist an F5 dispatch receipt record. Evidence recording
 *  validates against this durable record, so a caller cannot
 *  fabricate both a dispatchId and a matching payload hash. */
/** Server-side receipt minting: the payload hash is computed here
 *  from the canonical evidence fields, never supplied by the caller.
 *  Production ingestion registers receipts through this function
 *  (recordEvidenceFromDispatch), not by hand-writing hashes. */
/** The F5 dispatch lifecycle writer: records that a dispatch was
 *  actually issued to an actor. Receipts may only be minted against
 *  a dispatch recorded here. */
/** The only dispatch-issuance entry point: the server generates the
 *  dispatchId and records the issuance (and lifecycle) atomically.
 *  Callers cannot fabricate a dispatch record with a chosen id. */
export function issueDispatch(app: AppDatabase, input: { actor: string }): { dispatchId: string } {
  if (!input.actor) {
    throw new Error('dispatch issuance requires an actor');
  }
  const dispatchId = randomUUID();
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO integration_dispatch_issue (dispatch_id, actor, issued_at) VALUES (?, ?, ?)`,
      )
      .run(dispatchId, input.actor, now());
    app
      .statement(
        `INSERT OR IGNORE INTO integration_dispatch_lifecycle (dispatch_id, actor, event, recorded_at) VALUES (?, ?, 'dispatched', ?)`,
      )
      .run(dispatchId, input.actor, now());
  });
  return { dispatchId };
}

export function registerDispatchLifecycle(
  app: AppDatabase,
  input: { dispatchId: string; actor: string; event?: string },
): void {
  if (!input.dispatchId || !input.actor) {
    throw new Error('dispatch lifecycle requires dispatchId and actor');
  }
  app
    .statement(
      `INSERT OR IGNORE INTO integration_dispatch_lifecycle (dispatch_id, actor, event, recorded_at) VALUES (?, ?, ?, ?)`,
    )
    .run(input.dispatchId, input.actor, input.event ?? 'dispatched', now());
}

export function mintDispatchReceipt(
  app: AppDatabase,
  input: {
    dispatchId: string;
    aggregateId: string;
    namespace: 'verification' | 'review';
    key: string;
    digest: string;
    actor: string | null;
    payload: Record<string, unknown>;
  },
): void {
  if (!input.dispatchId) {
    throw new Error('dispatch receipt requires dispatchId');
  }
  if (input.actor) {
    const issued = app
      .statement<{ actor: string }>(
        'SELECT actor FROM integration_dispatch_issue WHERE dispatch_id = ?',
      )
      .get(input.dispatchId);
    if (!issued) {
      throw new Error(
        `dispatch ${input.dispatchId} was not issued through issueDispatch; receipt minting requires a server-issued dispatch`,
      );
    }
    if (issued.actor !== input.actor) {
      throw new Error(
        `dispatch ${input.dispatchId} issued actor ${issued.actor} does not match receipt actor ${input.actor}`,
      );
    }
  }
  registerDispatchReceipt(app, {
    dispatchId: input.dispatchId,
    aggregateId: input.aggregateId,
    namespace: input.namespace,
    key: input.key,
    digest: input.digest,
    actor: input.actor,
    payloadHash: hash(input.payload),
  });
}

export function registerDispatchReceipt(
  app: AppDatabase,
  input: {
    dispatchId: string;
    aggregateId: string;
    namespace: 'verification' | 'review';
    key: string;
    digest: string;
    actor: string | null;
    payloadHash: string;
  },
): void {
  if (!input.dispatchId || !input.payloadHash) {
    throw new Error('dispatch receipt requires dispatchId and payloadHash');
  }
  // A dispatch id is scoped to its namespace and intent key, so a
  // verification and a review may share a transport dispatch id.
  const scoped = `${input.dispatchId}:${input.namespace}:${input.key}:${input.digest}`;
  withWriteTransaction(app, () => {
    const epoch = evidenceEpoch(app, input.aggregateId);
    app
      .statement(
        `INSERT INTO integration_dispatch_receipts (dispatch_id, aggregate_id, namespace, key, digest, epoch, actor, payload_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dispatch_id) DO NOTHING`,
      )
      .run(
        scoped,
        input.aggregateId,
        input.namespace,
        input.key,
        input.digest,
        epoch,
        input.actor,
        input.payloadHash,
        now(),
      );
  });
}

function assertDispatchReceipt(
  app: AppDatabase,
  aggregateId: string,
  namespace: 'verification' | 'review',
  input: { intentKey: string; digest: string },
  receipt: { dispatchId: string; payloadHash: string },
  actor: string | null,
): void {
  const row = app
    .statement<{
      aggregate_id: string;
      namespace: string;
      key: string;
      digest: string;
      epoch: number;
      actor: string | null;
      payload_hash: string;
    }>(
      'SELECT aggregate_id, namespace, key, digest, epoch, actor, payload_hash FROM integration_dispatch_receipts WHERE dispatch_id = ?',
    )
    .get(`${receipt.dispatchId}:${namespace}:${input.intentKey}:${input.digest}`);
  if (!row) {
    throw new Error(
      `${namespace} receipt dispatch ${receipt.dispatchId} has no durable F5 dispatch record`,
    );
  }
  if (
    row.aggregate_id !== aggregateId ||
    row.namespace !== namespace ||
    row.key !== input.intentKey ||
    row.digest !== input.digest ||
    row.actor !== actor ||
    row.payload_hash !== receipt.payloadHash ||
    row.epoch !== evidenceEpoch(app, aggregateId)
  ) {
    throw new Error(
      `${namespace} receipt dispatch ${receipt.dispatchId} does not match this aggregate, digest, epoch, key or actor`,
    );
  }
}

export function recordVerification(
  app: AppDatabase,
  aggregateId: string,
  input: {
    digest: string;
    checks: CandidateCheck[];
    executionId: string;
    verifiedBy?: string;
    intentKey: string;
    receipt: { dispatchId: string; payloadHash: string };
  },
): void {
  if (!input.receipt?.dispatchId) {
    throw new Error(
      'verification requires a durable dispatch receipt (dispatchId) bound to the digest',
    );
  }
  if (
    input.receipt.payloadHash !==
    hash({
      executionId: input.executionId,
      verifiedBy: input.verifiedBy ?? null,
      checks: input.checks,
      digest: input.digest,
    })
  ) {
    throw new Error('verification receipt payload hash does not match the recorded evidence');
  }
  const agg = getAggregate(app, aggregateId);
  if (input.digest !== agg.digest) {
    throw new Error(`verification digest does not match aggregate digest for ${aggregateId}`);
  }
  if (agg.status === 'accepted' || agg.status === 'applied') {
    throw new Error(
      `aggregate ${aggregateId} is ${agg.status}; verification evidence is frozen at acceptance`,
    );
  }
  assertDispatchReceipt(
    app,
    aggregateId,
    'verification',
    input,
    input.receipt,
    input.verifiedBy ?? null,
  );
  if (!input.checks.length) {
    throw new Error('verification requires at least one check');
  }
  if (!input.checks.some((c) => c.kind === 'combined')) {
    throw new Error('verification requires a combined check for the aggregate digest');
  }
  for (const check of input.checks) {
    if (!['passed', 'failed', 'skipped'].includes(check.status)) {
      throw new Error(`invalid check status ${check.status}`);
    }
  }
  if (!input.executionId) {
    throw new Error('verification requires an observed combined execution id bound to the digest');
  }
  if (!input.verifiedBy) {
    throw new Error('verification requires a verified_by actor identity bound to the digest');
  }
  if (!input.intentKey) {
    throw new Error(
      'verification requires an intent key binding the observed execution to the digest',
    );
  }
  const priorReview = app
    .statement<{ reviewer: string }>(
      'SELECT reviewer FROM integration_reviews WHERE aggregate_id = ? AND digest = ? AND epoch = ? ORDER BY id DESC LIMIT 1',
    )
    .get(aggregateId, input.digest, evidenceEpoch(app, aggregateId));
  if (priorReview?.reviewer === input.verifiedBy) {
    throw new Error('verification actor must be independent of the review actor');
  }
  withWriteTransaction(app, () => {
    const epoch = evidenceEpoch(app, aggregateId);
    app
      .statement(
        `INSERT INTO integration_evidence_intents (aggregate_id, namespace, key, digest, epoch, actor, created_at)
      VALUES (?, 'verification', ?, ?, ?, ?, ?)`,
      )
      .run(aggregateId, input.intentKey, agg.digest, epoch, input.verifiedBy ?? null, now());
    app
      .statement(
        `INSERT OR IGNORE INTO integration_verification_epochs (verification_id, aggregate_id, epoch, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(input.executionId, aggregateId, epoch, now());
    app
      .statement(
        `INSERT INTO integration_evidence_intent_epoch (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'verification', ?, ?, ?, ?, ?)`,
      )
      .run(aggregateId, input.intentKey, agg.digest, epoch, input.verifiedBy ?? null, now());
    app
      .statement(
        `INSERT INTO integration_evidence_receipts (receipt_id, aggregate_id, namespace, key, digest, epoch, actor, dispatch_id, review_id, payload_hash, created_at)
      VALUES (?, ?, 'verification', ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        `receipt:${aggregateId}:verification:${input.intentKey}`,
        aggregateId,
        input.intentKey,
        agg.digest,
        epoch,
        input.verifiedBy ?? null,
        input.receipt.dispatchId,
        input.receipt.payloadHash,
        now(),
      );
    for (const check of input.checks) {
      app
        .statement(
          `INSERT INTO integration_checks (aggregate_id, digest, kind, status, detail, epoch, execution_id, verified_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          aggregateId,
          agg.digest,
          check.kind,
          check.status,
          check.detail ?? null,
          epoch,
          input.executionId,
          input.verifiedBy ?? null,
          now(),
        );
    }
  });
}

export function recordReview(
  app: AppDatabase,
  aggregateId: string,
  input: {
    digest: string;
    reviewer: string;
    outcome: 'approved' | 'changes_requested' | 'rejected';
    findings: string[];
    readOnly?: boolean;
    reviewId: string;
    intentKey: string;
    receipt: { dispatchId: string; payloadHash: string };
  },
): void {
  if (!input.receipt?.dispatchId) {
    throw new Error('review requires a durable dispatch receipt (dispatchId) bound to the digest');
  }
  if (
    input.receipt.payloadHash !==
    hash({
      reviewId: input.reviewId,
      reviewer: input.reviewer,
      outcome: input.outcome,
      findings: input.findings,
      digest: input.digest,
    })
  ) {
    throw new Error('review receipt payload hash does not match the recorded evidence');
  }
  const agg = getAggregate(app, aggregateId);
  if (input.digest !== agg.digest) {
    throw new Error(`review digest does not match aggregate digest for ${aggregateId}`);
  }
  if (agg.status === 'accepted' || agg.status === 'applied') {
    throw new Error(
      `aggregate ${aggregateId} is ${agg.status}; review evidence is frozen at acceptance`,
    );
  }
  assertDispatchReceipt(app, aggregateId, 'review', input, input.receipt, input.reviewer);
  if (!input.reviewer) {
    throw new Error('review requires a reviewer identity');
  }
  if (input.readOnly !== true) {
    throw new Error('review must be read-only against the actual combined proposal');
  }
  if (!input.reviewId) {
    throw new Error('review requires an independent review id bound to the digest');
  }
  if (!input.intentKey) {
    throw new Error('review requires an intent key binding the independent review to the digest');
  }
  const verifiers = app
    .statement<{ verified_by: string | null }>(
      'SELECT verified_by FROM integration_checks WHERE aggregate_id = ? AND digest = ? AND epoch = ? AND verified_by IS NOT NULL',
    )
    .all(aggregateId, input.digest, evidenceEpoch(app, aggregateId));
  if (verifiers.some((v) => v.verified_by === input.reviewer)) {
    throw new Error('reviewer must be independent of every current-epoch verification actor');
  }
  withWriteTransaction(app, () => {
    const epoch = evidenceEpoch(app, aggregateId);
    app
      .statement(
        `INSERT INTO integration_evidence_intents (aggregate_id, namespace, key, digest, epoch, actor, created_at)
      VALUES (?, 'review', ?, ?, ?, ?, ?)`,
      )
      .run(aggregateId, input.intentKey, agg.digest, epoch, input.reviewer, now());
    app
      .statement(
        `INSERT OR IGNORE INTO integration_review_epochs (review_id, aggregate_id, epoch, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(input.reviewId, aggregateId, epoch, now());
    app
      .statement(
        `INSERT INTO integration_evidence_intent_epoch (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'review', ?, ?, ?, ?, ?)`,
      )
      .run(aggregateId, input.intentKey, agg.digest, epoch, input.reviewer, now());
    app
      .statement(
        `INSERT INTO integration_evidence_receipts (receipt_id, aggregate_id, namespace, key, digest, epoch, actor, dispatch_id, review_id, payload_hash, created_at)
      VALUES (?, ?, 'review', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `receipt:${aggregateId}:review:${input.intentKey}`,
        aggregateId,
        input.intentKey,
        agg.digest,
        epoch,
        input.reviewer,
        input.receipt.dispatchId,
        input.reviewId,
        input.receipt.payloadHash,
        now(),
      );
    app
      .statement(
        `INSERT INTO integration_reviews (aggregate_id, digest, reviewer, outcome, findings_json, epoch, review_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        aggregateId,
        agg.digest,
        input.reviewer,
        input.outcome,
        JSON.stringify(input.findings),
        epoch,
        input.reviewId,
        now(),
      );
  });
}

interface IntentRow {
  aggregate_id: string;
  expected_revision: string;
  expected_digest: string;
  override_hash: string | null;
}
/** Immutable intent ledger: one record per (namespace, key), never
 *  overwritten, so an acceptance record survives a later apply. */
function intentLookup(
  app: AppDatabase,
  namespace: string,
  key: string,
  aggregateId: string,
  expectedRevision?: string,
  expectedDigest?: string,
  overrideHash?: string,
): AggregateRecord | null {
  const row = app
    .statement<IntentRow>(
      'SELECT aggregate_id, expected_revision, expected_digest, override_hash FROM integration_intents WHERE namespace = ? AND key = ?',
    )
    .get(namespace, key);
  if (!row) {
    return null;
  }
  if (row.aggregate_id !== aggregateId) {
    throw new Error(`idempotency key ${key} already used for a different aggregate`);
  }
  if (expectedRevision !== undefined && row.expected_revision !== expectedRevision) {
    throw new Error(`idempotency key ${key} was recorded with a different expected revision`);
  }
  if (expectedDigest !== undefined && row.expected_digest !== expectedDigest) {
    throw new Error(`idempotency key ${key} was recorded with a different expected digest`);
  }
  if (row.override_hash !== null && row.override_hash !== overrideHash) {
    throw new Error(`idempotency key ${key} was recorded with a different override decision`);
  }
  if (row.override_hash === null && overrideHash !== undefined) {
    throw new Error(`idempotency key ${key} was recorded without an override decision`);
  }
  return getAggregate(app, row.aggregate_id);
}
function recordIntent(
  app: AppDatabase,
  namespace: string,
  key: string,
  aggregateId: string,
  expectedRevision: string,
  expectedDigest: string,
  overrideHash?: string,
): void {
  app
    .statement(
      `INSERT INTO integration_intents (namespace, key, aggregate_id, expected_revision, expected_digest, override_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      namespace,
      key,
      aggregateId,
      expectedRevision,
      expectedDigest,
      overrideHash ?? null,
      now(),
    );
}
/** Evidence recorded against an intent is durable provenance: both a
 *  verification and a review must have an intent row for the current
 *  epoch/digest before acceptance or apply may rely on them. */
function requireEvidenceIntents(app: AppDatabase, agg: AggregateRecord): void {
  const epoch = evidenceEpoch(app, agg.id);
  for (const namespace of ['verification', 'review'] as const) {
    const row = app
      .statement<{ n: number }>(
        'SELECT COUNT(*) AS n FROM integration_evidence_intents WHERE aggregate_id = ? AND namespace = ? AND digest = ? AND epoch = ?',
      )
      .get(agg.id, namespace, agg.digest, epoch)!.n;
    if (!row) {
      throw new Error(
        `aggregate ${agg.id} has no intent-backed ${namespace} evidence for its current digest and epoch`,
      );
    }
  }
  // Every digest-current evidence row at the current epoch must be
  // epoch-pinned in the intent ledger; a directly inserted row that
  // bypassed recordVerification/recordReview does not count.
  const unpinnedChecks =
    app
      .statement<{ n: number }>(
        `SELECT COUNT(*) AS n FROM integration_checks c
    WHERE c.aggregate_id = ? AND c.digest = ? AND c.epoch = ?
    AND NOT EXISTS (SELECT 1 FROM integration_verification_epochs v WHERE v.aggregate_id = c.aggregate_id AND v.epoch = c.epoch AND v.verification_id = c.execution_id)`,
      )
      .get(agg.id, agg.digest, epoch)?.n ?? 0;
  if (unpinnedChecks) {
    throw new Error(
      `aggregate ${agg.id} has verification evidence not pinned to its current epoch`,
    );
  }
  for (const namespace of ['verification', 'review'] as const) {
    const n = app
      .statement<{ n: number }>(
        'SELECT COUNT(*) AS n FROM integration_evidence_receipts WHERE aggregate_id = ? AND namespace = ? AND digest = ? AND epoch = ?',
      )
      .get(agg.id, namespace, agg.digest, epoch)!.n;
    if (!n) {
      throw new Error(
        `aggregate ${agg.id} has no durable receipt for its current ${namespace} evidence`,
      );
    }
  }
  const unpinnedReviews =
    app
      .statement<{ n: number }>(
        `SELECT COUNT(*) AS n FROM integration_reviews r
    WHERE r.aggregate_id = ? AND r.digest = ? AND r.epoch = ?
    AND NOT EXISTS (SELECT 1 FROM integration_review_epochs v WHERE v.aggregate_id = r.aggregate_id AND v.epoch = r.epoch AND v.review_id = r.review_id)`,
      )
      .get(agg.id, agg.digest, epoch)?.n ?? 0;
  if (unpinnedReviews) {
    throw new Error(`aggregate ${agg.id} has review evidence not pinned to its current epoch`);
  }
}
export function approveTeamPlan(
  app: AppDatabase,
  input: { teamId: number; planRevision: number; approvedBy: string },
): void {
  if (!input.approvedBy) {
    throw new Error('plan approval requires an approver identity');
  }
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO integration_plan_approvals (team_id, plan_revision, approved_by, state, created_at)
      VALUES (?, ?, ?, 'active', ?) ON CONFLICT(team_id, plan_revision) DO UPDATE SET approved_by = excluded.approved_by, state = 'active', generation = generation + 1, created_at = excluded.created_at`,
      )
      .run(input.teamId, input.planRevision, input.approvedBy, now());
  });
}
export function revokeTeamPlan(
  app: AppDatabase,
  input: { teamId: number; planRevision: number },
): void {
  withWriteTransaction(app, () => {
    const row = app
      .statement<{ state: string }>(
        'SELECT state FROM integration_plan_approvals WHERE team_id = ? AND plan_revision = ?',
      )
      .get(input.teamId, input.planRevision);
    if (!row) {
      throw new Error(
        `no approval record for team ${input.teamId} plan revision ${input.planRevision}; nothing to revoke`,
      );
    }
    app
      .statement(
        "UPDATE integration_plan_approvals SET state = 'revoked' WHERE team_id = ? AND plan_revision = ?",
      )
      .run(input.teamId, input.planRevision);
  });
}

export function assertPlanSetCurrent(app: AppDatabase, agg: AggregateRecord): void {
  if (agg.plan_revision === undefined || agg.plan_revision === null || !agg.required_set_json) {
    // Unbound legacy aggregates carry no plan binding to revalidate;
    // bound aggregates must prove a current active approval.
    return;
  }
  const candidateIds = agg.candidateIds;
  const teams = app
    .statement<{ team_id: number }>(
      'SELECT DISTINCT team_id FROM integration_candidates WHERE id IN (SELECT value FROM json_each(?))',
    )
    .all(JSON.stringify(candidateIds))
    .map((r) => r.team_id);
  if (teams.length !== 1) {
    throw new Error(`aggregate ${agg.id} candidate set does not belong to exactly one team`);
  }
  const live = app
    .statement<{ id: string }>(
      'SELECT id FROM integration_candidates WHERE team_id = ? AND plan_revision = ? ORDER BY id',
    )
    .all(teams[0], agg.plan_revision)
    .map((r) => r.id);
  const approval = app
    .statement<{ state: string; generation: number }>(
      'SELECT state, generation FROM integration_plan_approvals WHERE team_id = ? AND plan_revision = ?',
    )
    .get(teams[0], agg.plan_revision);
  if (!approval) {
    throw new Error(
      `aggregate ${agg.id} plan revision ${agg.plan_revision} has no approval record for team ${teams[0]}`,
    );
  }
  if (approval.state !== 'active') {
    throw new Error(
      `aggregate ${agg.id} plan revision ${agg.plan_revision} was revoked for team ${teams[0]}`,
    );
  }
  if (
    agg.plan_revision !== undefined &&
    agg.plan_revision !== null &&
    (agg.approval_generation === undefined || agg.approval_generation === null)
  ) {
    throw new Error(
      `aggregate ${agg.id} has no approval generation bound (frozen before generation binding); a new freeze, verification, review and acceptance are required`,
    );
  }
  if (
    agg.approval_generation !== undefined &&
    agg.approval_generation !== null &&
    approval.generation !== agg.approval_generation
  ) {
    throw new Error(
      `aggregate ${agg.id} was frozen under plan approval generation ${agg.approval_generation}, but the current generation is ${approval.generation}; a new freeze, verification, review and acceptance are required`,
    );
  }
  const advanced =
    app
      .statement<{ count: number }>(
        'SELECT COUNT(*) AS count FROM integration_candidates WHERE team_id = ? AND plan_revision > ?',
      )
      .get(teams[0], agg.plan_revision)?.count ?? 0;
  if (
    JSON.stringify(live) !== JSON.stringify(parse<string[]>(agg.required_set_json, [])) ||
    advanced > 0
  ) {
    throw new Error(
      `aggregate ${agg.id} required set is stale: live plan-${agg.plan_revision} registrations no longer match the frozen set`,
    );
  }
}

function evidenceEpoch(app: AppDatabase, aggregateId: string): number {
  const row = app
    .statement<{ epoch: number | null }>(
      'SELECT MAX(epoch) AS epoch FROM integration_evidence_epoch WHERE aggregate_id = ?',
    )
    .get(aggregateId);
  if (row?.epoch === undefined || row.epoch === null) {
    app
      .statement(
        'INSERT OR IGNORE INTO integration_evidence_epoch (aggregate_id, epoch, created_at) VALUES (?, 0, ?)',
      )
      .run(aggregateId, now());
    return 0;
  }
  return row.epoch;
}

function bumpEvidenceEpoch(app: AppDatabase, aggregateId: string): number {
  const next = evidenceEpoch(app, aggregateId) + 1;
  app
    .statement(
      'INSERT INTO integration_evidence_epoch (aggregate_id, epoch, created_at) VALUES (?, ?, ?)',
    )
    .run(aggregateId, next, now());
  app
    .statement('UPDATE integration_aggregates SET evidence_epoch = ?, updated_at = ? WHERE id = ?')
    .run(next, now(), aggregateId);
  return next;
}

/** Production F5 dispatch-ingestion entry point: record evidence
 *  only through a dispatch that was first registered with the
 *  durable record its actor/digest/epoch claim. Callers cannot
 *  bypass registerDispatchReceipt: recordVerification/recordReview
 *  refuse any dispatchId with no matching durable record. This is
 *  the boundary the external F5 dispatcher writes through; the
 *  integration store itself never fabricates dispatch records. */
export function recordEvidenceFromDispatch(
  app: AppDatabase,
  aggregateId: string,
  input:
    | {
        namespace: 'verification';
        dispatchId: string;
        verifiedBy: string;
        executionId: string;
        checks: unknown[];
        intentKey: string;
      }
    | {
        namespace: 'review';
        dispatchId: string;
        reviewer: string;
        outcome: 'approved' | 'changes_requested' | 'rejected';
        findings: string[];
        reviewId: string;
        intentKey: string;
      },
): void {
  const agg = getAggregate(app, aggregateId);
  if (input.namespace === 'verification') {
    recordVerification(app, aggregateId, {
      digest: agg.digest,
      intentKey: input.intentKey,
      verifiedBy: input.verifiedBy,
      executionId: input.executionId,
      checks: input.checks as never,
      receipt: {
        dispatchId: input.dispatchId,
        payloadHash: hash({
          executionId: input.executionId,
          verifiedBy: input.verifiedBy,
          checks: input.checks,
          digest: agg.digest,
        }),
      },
    });
  } else {
    recordReview(app, aggregateId, {
      digest: agg.digest,
      intentKey: input.intentKey,
      reviewer: input.reviewer,
      outcome: input.outcome,
      findings: input.findings,
      readOnly: true,
      reviewId: input.reviewId,
      receipt: {
        dispatchId: input.dispatchId,
        payloadHash: hash({
          reviewId: input.reviewId,
          reviewer: input.reviewer,
          outcome: input.outcome,
          findings: input.findings,
          digest: agg.digest,
        }),
      },
    });
  }
}

export function acceptAggregate(
  app: AppDatabase,
  aggregateId: string,
  input: {
    expectedRevision: string;
    expectedDigest: string;
    idempotencyKey: string;
    acceptedBy: string;
    runId?: number;
    override?: { by: string; reason: string; acknowledged?: string[] };
  },
): AggregateRecord {
  if (!input.acceptedBy) {
    throw new Error('acceptance requires an authenticated accepting actor (acceptedBy)');
  }
  if (input.runId !== undefined) {
    const bound = getAggregateRow(app, aggregateId) as { project_id: number | null };
    const run = app
      .statement<{ project_id: number }>('SELECT project_id FROM runs WHERE id = ?')
      .get(input.runId);
    if (!run) {
      throw new Error(`run ${input.runId} not found`);
    }
    if (bound.project_id !== null && bound.project_id !== run.project_id) {
      throw new Error(
        `run ${input.runId} belongs to project ${run.project_id}, not the aggregate's bound project ${bound.project_id}`,
      );
    }
  }
  return withWriteTransaction(app, () => {
    const overrideHash = input.override
      ? hash({
          by: input.override.by,
          reason: input.override.reason,
          acknowledged: [...(input.override.acknowledged ?? [])].sort(),
        })
      : undefined;
    const prior = intentLookup(
      app,
      'accept',
      input.idempotencyKey,
      aggregateId,
      input.expectedRevision,
      input.expectedDigest,
      overrideHash,
    );
    if (prior) {
      return prior;
    }
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'frozen') {
      throw new Error(
        `aggregate ${aggregateId} is ${agg.status}; only a frozen aggregate can be accepted`,
      );
    }
    if (input.expectedRevision !== agg.revision) {
      throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    }
    if (input.expectedDigest !== agg.digest) {
      throw new Error(`expected digest mismatch for aggregate ${aggregateId}`);
    }
    assertPlanSetCurrent(app, agg);
    requireEvidenceIntents(app, agg);
    const checks = app
      .statement<{ kind: string; status: string; execution_id: string; detail: string | null }>(
        'SELECT kind, status, execution_id, detail FROM integration_checks WHERE aggregate_id = ? AND digest = ? AND epoch = ? ORDER BY id',
      )
      .all(aggregateId, agg.digest, evidenceEpoch(app, aggregateId));
    const latestReview = app
      .statement<{ outcome: string; findings_json: string; review_id: string }>(
        'SELECT outcome, findings_json, review_id FROM integration_reviews WHERE aggregate_id = ? AND digest = ? AND epoch = ? ORDER BY id DESC LIMIT 1',
      )
      .get(aggregateId, agg.digest, evidenceEpoch(app, aggregateId));
    const clean =
      checks.length > 0 &&
      checks.some((c) => c.kind === 'combined' && c.status === 'passed') &&
      !checks.some((c) => c.status !== 'passed') &&
      latestReview?.outcome === 'approved' &&
      parse<string[]>(latestReview.findings_json, []).length === 0;
    if (
      latestReview?.review_id &&
      checks.some((c) => c.execution_id && c.execution_id === latestReview.review_id)
    ) {
      throw new Error(
        `aggregate ${aggregateId} review and verification share an execution id; independent review is required`,
      );
    }
    if (!clean) {
      // Bounded correction / explicit override: adverse current-epoch
      // evidence blocks acceptance unless a user decision is recorded.
      if (!input.override?.by || !input.override?.reason) {
        throw new Error(
          `aggregate ${aggregateId} requires current passing combined verification and a latest approved review with no findings bound to its digest, or an explicit override decision`,
        );
      }
      if (!checks.length || !latestReview) {
        throw new Error(`aggregate ${aggregateId} has no current-epoch evidence to override`);
      }
      if (!input.override.acknowledged?.length) {
        throw new Error(
          `override for ${aggregateId} must acknowledge the specific adverse evidence`,
        );
      }
      const adverse = [
        ...new Set(
          checks
            .filter((c) => c.status !== 'passed')
            .map(
              (c) =>
                `${c.kind}:${c.status}:${hash({ kind: c.kind, status: c.status, detail: c.detail ?? null, execution_id: c.execution_id }).slice(0, 16)}`,
            ),
        ),
      ];
      if (latestReview.outcome !== 'approved') {
        adverse.push(`review:${latestReview.outcome}`);
      }
      const reviewFindings = parse<string[]>(latestReview.findings_json, []);
      if (reviewFindings.length) {
        adverse.push(
          `review:findings:${reviewFindings.length}:${hash(reviewFindings).slice(0, 16)}`,
        );
      }
      if (adverse.some((a) => !input.override!.acknowledged!.includes(a))) {
        throw new Error(
          `override for ${aggregateId} must acknowledge every adverse check: ${adverse.join(', ')}`,
        );
      }
      const actors = new Set<string>([
        ...app
          .statement<{ verified_by: string | null }>(
            'SELECT DISTINCT verified_by FROM integration_checks WHERE aggregate_id = ? AND digest = ? AND epoch = ? AND verified_by IS NOT NULL',
          )
          .all(aggregateId, agg.digest, evidenceEpoch(app, aggregateId))
          .map((r) => r.verified_by as string),
        ...app
          .statement<{ reviewer: string }>(
            'SELECT DISTINCT reviewer FROM integration_reviews WHERE aggregate_id = ? AND digest = ? AND epoch = ?',
          )
          .all(aggregateId, agg.digest, evidenceEpoch(app, aggregateId))
          .map((r) => r.reviewer),
      ]);
      if (actors.has(input.override.by)) {
        throw new Error(
          `override for ${aggregateId} must come from a user distinct from every current-epoch verification and review actor`,
        );
      }
      app
        .statement(
          `INSERT INTO integration_overrides (id, aggregate_id, digest, by, reason, epoch, acknowledged_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          aggregateId,
          agg.digest,
          input.override.by,
          input.override.reason,
          evidenceEpoch(app, aggregateId),
          JSON.stringify(input.override.acknowledged),
          now(),
        );
    }
    recordIntent(
      app,
      'accept',
      input.idempotencyKey,
      aggregateId,
      agg.revision,
      agg.digest,
      overrideHash,
    );
    // The acceptance decision is created HERE, in the acceptance
    // transaction, by the authenticated actor — the F6 bridge binds
    // to this row and never mints its own decision.
    // The acceptance decision is created HERE, in the acceptance
    // transaction, by the authenticated actor — the F6 bridge binds
    // to this row and never mints its own decision. run_decisions.run_id
    // is a real FK, so the row is created when the caller supplies a run.
    const decisionId = input.runId !== undefined ? randomUUID() : null;
    if (decisionId && input.runId !== undefined) {
      app
        .statement(
          `INSERT INTO run_decisions (id, run_id, kind, decision, target_digest, actor, expected_run_version, reason, created_at, outcome) VALUES (?, ?, 'integration_aggregate_acceptance', 'accept', ?, ?, 0, ?, ?, 'recorded')`,
        )
        .run(
          decisionId,
          input.runId,
          agg.digest,
          input.acceptedBy,
          `acceptance of aggregate ${aggregateId}`,
          now(),
        );
    }
    app
      .statement(
        "UPDATE integration_aggregates SET status = 'accepted', idempotency_key = ?, decision_id = ?, updated_at = ? WHERE id = ?",
      )
      .run(`accept:${input.idempotencyKey}`, decisionId, now(), aggregateId);
    const nonTerminal =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_apply_operations WHERE aggregate_id = ? AND state IN ('in-progress', 'blocked', 'reclaiming')",
        )
        .get(aggregateId)?.n ?? 0;
    if (!nonTerminal) {
      app
        .statement(
          `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at) VALUES (?, 'accepted', 1, NULL, 1, ?)
      ON CONFLICT(key) DO UPDATE SET state = 'accepted', updated_at = excluded.updated_at`,
        )
        .run(`accept:${input.idempotencyKey}`, now());
    }
    return getAggregate(app, aggregateId);
  });
}

export function rejectAggregate(
  app: AppDatabase,
  aggregateId: string,
  input: {
    expectedRevision: string;
    idempotencyKey: string;
  },
): AggregateRecord {
  return withWriteTransaction(app, () => {
    const prior = intentLookup(
      app,
      'reject',
      input.idempotencyKey,
      aggregateId,
      input.expectedRevision,
    );
    if (prior) {
      return prior;
    }
    const agg = getAggregate(app, aggregateId);
    if (input.expectedRevision !== agg.revision) {
      throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    }
    if (agg.status !== 'frozen') {
      throw new Error(
        `aggregate ${aggregateId} is ${agg.status}; only a frozen aggregate can be rejected`,
      );
    }
    recordIntent(app, 'reject', input.idempotencyKey, aggregateId, agg.revision, agg.digest);
    app
      .statement(
        "UPDATE integration_aggregates SET status = 'rejected', idempotency_key = ?, updated_at = ? WHERE id = ?",
      )
      .run(`reject:${input.idempotencyKey}`, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

/** Legacy IntegrationFs apply. Production mutations MUST go through
 *  the F6 bridge (applyAggregateViaF6), which revalidates authority,
 *  enforces preimages and journals through F6 applyOperation. This
 *  path is retained for tests only and refuses unless the caller
 *  explicitly acknowledges the legacy path with `legacyOnly: true`. */
export function applyAggregate(
  app: AppDatabase,
  aggregateId: string,
  input: {
    legacyOnly?: boolean;
    fs: IntegrationFs;
    idempotencyKey: string;
    expectedRevision: string;
    workspaceRoot: string;
    acquireHold: () => () => void;
    projectId: number;
  },
): AggregateRecord {
  if (input.legacyOnly !== true) {
    throw new Error(
      'legacy IntegrationFs applyAggregate is test-only; production applies must use applyAggregateViaF6 with legacyOnly: true acknowledgement',
    );
  }
  if (typeof input.fs.canonicalRoot !== 'function') {
    throw new Error('apply requires an fs canonicalRoot identity probe');
  }
  if (resolve(input.fs.canonicalRoot()) !== resolve(input.workspaceRoot)) {
    throw new Error('workspace root does not match the canonical project identity');
  }
  // Persisted M0 ownership is mandatory: the registered project's
  // canonical root must be the workspace being applied to, not merely
  // a caller string. (Routing the mutations through F6 applyOperation
  // remains a tracked follow-up; the guard journal below is the
  // durable reconciliation record in the meantime.)
  if (input.projectId === undefined || input.projectId === null) {
    throw new Error('apply requires a registered projectId');
  }
  const project = app
    .statement<{ root_path: string }>('SELECT root_path FROM projects WHERE id = ?')
    .get(input.projectId);
  if (!project) {
    throw new Error(`project ${input.projectId} not found`);
  }
  let registeredRoot: string;
  try {
    registeredRoot = canonicalizePath(project.root_path);
  } catch {
    registeredRoot = resolve(project.root_path);
  }
  if (resolve(registeredRoot) !== resolve(input.fs.canonicalRoot())) {
    throw new Error('registered project root does not match the canonical project identity');
  }
  const release = input.acquireHold();
  try {
    return applyAggregateInner(app, aggregateId, {
      fs: input.fs,
      idempotencyKey: input.idempotencyKey,
      expectedRevision: input.expectedRevision,
      workspaceRoot: input.workspaceRoot,
    });
  } finally {
    release();
  }
}

/** Re-validate acceptance authority at apply time: a later adverse
 *  review or failed check invalidates the acceptance. */
export function assertStillAuthorized(
  app: AppDatabase,
  agg: AggregateRecord,
  expectedEpoch?: number,
): void {
  if (expectedEpoch !== undefined && evidenceEpoch(app, agg.id) !== expectedEpoch) {
    throw new Error(
      `aggregate ${agg.id} evidence epoch advanced from ${expectedEpoch} to ${evidenceEpoch(app, agg.id)}; re-review and acceptance are required`,
    );
  }
  assertPlanSetCurrent(app, agg);
  requireEvidenceIntents(app, agg);
  const override = app
    .statement<{ by: string }>(
      'SELECT by FROM integration_overrides WHERE aggregate_id = ? AND digest = ? AND epoch = ? LIMIT 1',
    )
    .get(agg.id, agg.digest, evidenceEpoch(app, agg.id));
  if (override) {
    // An explicit user override recorded for this exact digest and epoch
    // authorizes apply despite adverse evidence; a stale epoch or digest
    // does not.
    const hasEvidence =
      app
        .statement<{ n: number }>(
          'SELECT COUNT(*) AS n FROM integration_checks WHERE aggregate_id = ? AND digest = ? AND epoch = ?',
        )
        .get(agg.id, agg.digest, evidenceEpoch(app, agg.id))?.n ?? 0;
    if (!hasEvidence) {
      throw new Error(`aggregate ${agg.id} override has no current-epoch evidence`);
    }
    return;
  }
  const checks = app
    .statement<{ kind: string; status: string }>(
      'SELECT kind, status FROM integration_checks WHERE aggregate_id = ? AND digest = ? AND epoch = ?',
    )
    .all(agg.id, agg.digest, evidenceEpoch(app, agg.id));
  if (
    !checks.length ||
    !checks.some((c) => c.kind === 'combined' && c.status === 'passed') ||
    checks.some((c) => c.status !== 'passed')
  ) {
    throw new Error(
      `aggregate ${agg.id} no longer has current passing combined verification bound to its digest`,
    );
  }
  const latestReview = app
    .statement<{ outcome: string; findings_json: string }>(
      'SELECT outcome, findings_json FROM integration_reviews WHERE aggregate_id = ? AND digest = ? AND epoch = ? ORDER BY id DESC LIMIT 1',
    )
    .get(agg.id, agg.digest, evidenceEpoch(app, agg.id));
  if (
    latestReview?.outcome !== 'approved' ||
    parse<string[]>(latestReview.findings_json, []).length
  ) {
    throw new Error(
      `aggregate ${agg.id} no longer has a latest approved review with no findings bound to its digest`,
    );
  }
}

/** Startup reconciler for interrupted apply operations. For each
 *  in-progress operation, classify its pending journal paths against
 *  observed bytes: all preimages -> terminal rolled-back; all
 *  postimages -> applied; anything else -> uncertain (blocked until an
 *  operator reconciles). Idempotent; leaves operations without fs
 *  evidence untouched.
 *  Recovery claims are generation-keyed: an in-progress operation is
 *  reclassified only when the caller proves abandonment for its exact
 *  (key, generation) and the claim UPDATE flips it to a reclaiming
 *  state in the same guarded statement, so a stale reader can never
 *  finalize another writer's attempt. Operations with a NULL/legacy
 *  workspace root are never probed against a foreign filesystem. */
export function reconcileInterruptedApplies(
  app: AppDatabase,
  fs: IntegrationFs,
  opts: {
    abandonedKeys?: readonly string[];
    abandonedTokens?: readonly string[];
    abandonedGenerations?: readonly string[];
  } = {},
): string[] {
  const reconciled: string[] = [];
  const abandoned = new Set(opts.abandonedKeys ?? []);
  const abandonedTokens = new Set(opts.abandonedTokens ?? []);
  const abandonedGenerations = new Set(opts.abandonedGenerations ?? []);
  let fsRoot: string | null = null;
  let fsRootKnown = false;
  try {
    if (typeof fs.canonicalRoot === 'function') {
      fsRoot = resolve(fs.canonicalRoot());
      fsRootKnown = true;
    }
  } catch {
    fsRootKnown = false;
  }
  for (const op of app
    .statement<{
      key: string;
      aggregate_id: string;
      state: string;
      workspace_root: string | null;
      owner_token: string | null;
      attempt_no: number;
      generation: number;
    }>(
      "SELECT key, aggregate_id, state, workspace_root, owner_token, attempt_no, generation FROM integration_apply_operations WHERE state IN ('in-progress', 'blocked', 'reclaiming')",
    )
    .all()) {
    const generation = op.generation ?? 1;
    const attemptNo = op.attempt_no ?? 1;
    const claimed =
      op.state === 'reclaiming' ||
      abandoned.has(op.key) ||
      (op.owner_token !== null && abandonedTokens.has(op.owner_token)) ||
      abandonedGenerations.has(`${op.key}:${generation}`);
    if (op.state === 'in-progress' && !claimed) {
      continue;
    }
    if (!op.workspace_root) {
      continue;
    } // legacy/unscoped root: never probe a foreign filesystem
    if (!fsRootKnown) {
      continue;
    } // unknown canonical root: fail closed, never probe
    if (resolve(op.workspace_root) !== fsRoot) {
      continue;
    }
    // Atomically claim this exact generation before any write: only one
    // reconciler can win; a concurrent claim loses and is skipped.
    const claimToken = randomUUID();
    const claim = withWriteTransaction(app, () => {
      // CAS on the operation state: only one reconciler wins. A row
      // already 'reclaiming' is claimed by a live reconciler and is
      // skipped unless its recovery-state heartbeat is stale (>60s).
      // State-qualified CAS: only the state observed by the scanner,
      // and only explicitly recoverable states, can be claimed. A
      // terminal transition after the scan makes the UPDATE a no-op.
      if (!['in-progress', 'blocked', 'reclaiming'].includes(op.state)) {
        return false;
      }
      const res = app
        .statement(
          "UPDATE integration_apply_operations SET state = 'reclaiming' WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = ?",
        )
        .run(op.key, op.owner_token ?? null, attemptNo, generation, op.state);
      if ((res as unknown as { changes?: number }).changes !== 1) {
        return false;
      }
      // Recovery-state heartbeat uses SQLite datetime('now') format on
      // both write and compare, so the 60s staleness test is valid.
      const rsRes = app
        .statement(
          `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at, claim_token) VALUES (?, 'reclaiming', ?, ?, ?, datetime('now'), ?)
        ON CONFLICT(key) DO UPDATE SET state = 'reclaiming', generation = excluded.generation, owner_token = excluded.owner_token, attempt_no = excluded.attempt_no, updated_at = datetime('now'), claim_token = excluded.claim_token
        WHERE integration_recovery_state.state IN ('in-progress', 'blocked', 'reclaiming') AND (integration_recovery_state.state != 'reclaiming' OR integration_recovery_state.updated_at < datetime('now', '-60 seconds'))`,
        )
        .run(op.key, generation, op.owner_token ?? null, attemptNo, claimToken);
      return (rsRes as unknown as { changes?: number }).changes === 1;
    });
    if (!claim) {
      continue;
    }
    const rows = app
      .statement<{
        rel_path: string;
        preimage_json: string;
        postimage_json: string;
        state: string;
      }>(
        "SELECT rel_path, preimage_json, postimage_json, state FROM integration_apply_journal WHERE aggregate_id = ? AND state IN ('pending', 'blocked') AND (op_key IS NULL OR op_key = ?) AND attempt_no = ? AND generation = ?",
      )
      .all(op.aggregate_id, op.key, attemptNo, generation);
    const settleOp = (state: string, markAggregateApplied = false): boolean => {
      const rs = app
        .statement(
          "UPDATE integration_recovery_state SET state = ?, updated_at = ? WHERE key = ? AND state = 'reclaiming' AND generation = ? AND attempt_no = ? AND owner_token IS ? AND claim_token = ?",
        )
        .run(state, now(), op.key, generation, attemptNo, op.owner_token ?? null, claimToken);
      if ((rs as unknown as { changes?: number }).changes !== 1) {
        return false;
      }
      if (markAggregateApplied) {
        app
          .statement(
            "UPDATE integration_aggregates SET status = 'applied', updated_at = ? WHERE id = ?",
          )
          .run(now(), op.aggregate_id);
      }
      app
        .statement(
          "UPDATE integration_apply_operations SET state = ?, finished_at = ? WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = 'reclaiming'",
        )
        .run(state, now(), op.key, op.owner_token ?? null, attemptNo, generation);
      return true;
    };
    if (!rows.length) {
      withWriteTransaction(app, () => settleOp('rolled-back'));
      reconciled.push(op.key);
      continue;
    }
    const hasBlocked = rows.some((r) => r.state === 'blocked');
    const observed: (string | null | undefined)[] = [];
    let allPre = true,
      allPost = true;
    for (const r of rows) {
      let o: string | null;
      try {
        o = fs.read(r.rel_path);
      } catch (e) {
        o =
          (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : (undefined as unknown as string);
      }
      observed.push(o);
      if (o !== parse<string | null>(r.preimage_json, null)) {
        allPre = false;
      }
      if (o !== parse<string | null>(r.postimage_json, null)) {
        allPost = false;
      }
    }
    withWriteTransaction(app, () => {
      const fenced = app
        .statement<{ state: string; claim_token: string | null }>(
          'SELECT state, claim_token FROM integration_recovery_state WHERE key = ? AND generation = ? AND attempt_no = ?',
        )
        .get(op.key, generation, attemptNo);
      if (fenced?.state !== 'reclaiming' || fenced?.claim_token !== claimToken) {
        return;
      } // a newer claim owns this key; never settle its journal
      if (hasBlocked) {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]!;
          const next =
            observed[i] === parse<string | null>(r.preimage_json, null)
              ? 'rolled_back'
              : observed[i] === parse<string | null>(r.postimage_json, null)
                ? 'applied'
                : 'uncertain';
          app
            .statement(
              "UPDATE integration_apply_journal SET state = ? WHERE aggregate_id = ? AND rel_path = ? AND state = 'pending' AND (op_key IS NULL OR op_key = ?) AND attempt_no = ? AND generation = ?",
            )
            .run(next, op.aggregate_id, r.rel_path, op.key, attemptNo, generation);
        }
        settleOp(allPre || allPost ? 'rolled-back' : 'uncertain');
      } else if (allPre) {
        app
          .statement(
            "UPDATE integration_apply_journal SET state = 'rolled_back' WHERE aggregate_id = ? AND state = 'pending' AND (op_key IS NULL OR op_key = ?) AND attempt_no = ? AND generation = ?",
          )
          .run(op.aggregate_id, op.key, attemptNo, generation);
        settleOp('rolled-back');
      } else if (allPost) {
        app
          .statement(
            "UPDATE integration_apply_journal SET state = 'applied' WHERE aggregate_id = ? AND state = 'pending' AND (op_key IS NULL OR op_key = ?) AND attempt_no = ? AND generation = ?",
          )
          .run(op.aggregate_id, op.key, attemptNo, generation);
        settleOp('applied', true);
      } else {
        app
          .statement(
            "UPDATE integration_apply_journal SET state = 'uncertain' WHERE aggregate_id = ? AND state = 'pending' AND (op_key IS NULL OR op_key = ?) AND attempt_no = ? AND generation = ?",
          )
          .run(op.aggregate_id, op.key, attemptNo, generation);
        settleOp('uncertain');
      }
    });
    reconciled.push(op.key);
  }
  return reconciled;
}

/** Persistent ownership lease: abandonAll recovery is refused while
 *  another process holds a fresh (unreleased, recently heartbeated)
 *  lease, so a second server never classifies a live writer's
 *  operation as abandoned. */
export function acquireOwnershipLease(
  app: AppDatabase,
  ownerId: string,
  dbPath: string,
  pid: number,
): void {
  if (!ownerId) {
    throw new Error('ownership lease requires an owner identity');
  }
  withWriteTransaction(app, () => {
    const existing = app
      .statement<{ owner_id: string; heartbeat_at: string }>(
        'SELECT owner_id, heartbeat_at FROM integration_ownership_leases WHERE released_at IS NULL',
      )
      .get();
    if (existing && existing.owner_id !== ownerId) {
      const stale = Date.now() - Date.parse(existing.heartbeat_at) > 60_000;
      if (!stale) {
        throw new Error(
          `ownership lease is held by ${existing.owner_id}; refusing to take over a live owner`,
        );
      }
      app
        .statement(
          'UPDATE integration_ownership_leases SET released_at = ? WHERE owner_id = ? AND released_at IS NULL',
        )
        .run(now(), existing.owner_id);
    }
    app
      .statement(
        `INSERT INTO integration_ownership_leases (owner_id, db_path, pid, heartbeat_at, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET db_path = excluded.db_path, pid = excluded.pid, heartbeat_at = excluded.heartbeat_at, released_at = NULL`,
      )
      .run(ownerId, dbPath, pid, now(), now());
  });
}
/** Fenced heartbeat renewal: only the recorded owner, while its
 *  lease is unreleased, may refresh heartbeat_at. A displaced
 *  process cannot renew another process's lease. */
export function renewOwnershipLease(app: AppDatabase, ownerId: string): boolean {
  if (!ownerId) {
    throw new Error('ownership lease renewal requires an owner identity');
  }
  const res = app
    .statement(
      'UPDATE integration_ownership_leases SET heartbeat_at = ? WHERE owner_id = ? AND released_at IS NULL',
    )
    .run(now(), ownerId);
  return (res as unknown as { changes?: number }).changes === 1;
}

export function releaseOwnershipLease(app: AppDatabase, ownerId: string): void {
  app
    .statement(
      'UPDATE integration_ownership_leases SET released_at = ? WHERE owner_id = ? AND released_at IS NULL',
    )
    .run(now(), ownerId);
}

/** Startup recovery entry point: a process restart is proof of
 *  abandonment for every in-progress operation, so all of them are
 *  eligible for classification before writers are enabled. Claims are
 *  by generation, never by the bare idempotency key. */
export function recoverAtStartup(
  app: AppDatabase,
  fs: IntegrationFs,
  opts: {
    abandonedKeys?: readonly string[];
    abandonedTokens?: readonly string[];
    abandonedGenerations?: readonly string[];
    abandonAll?: boolean;
    leaseOwnerId?: string;
  } = {},
): string[] {
  if (
    !opts.abandonAll &&
    !(
      opts.abandonedKeys?.length ||
      opts.abandonedTokens?.length ||
      opts.abandonedGenerations?.length
    )
  ) {
    throw new Error(
      'recoverAtStartup requires explicit abandonment proof (abandonAll or abandonedKeys/abandonedTokens/abandonedGenerations) so a live writer in another process is never reclassified',
    );
  }
  if (opts.abandonAll) {
    const fresh =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_ownership_leases WHERE released_at IS NULL AND heartbeat_at > datetime('now', '-60 seconds') AND owner_id != ?",
        )
        .get(opts.leaseOwnerId ?? '')?.n ?? 0;
    if (fresh) {
      throw new Error('abandonAll refused: a fresh ownership lease is held by another process');
    }
    const keys = app
      .statement<{ key: string; generation: number }>(
        "SELECT key, generation FROM integration_apply_operations WHERE state IN ('in-progress', 'reclaiming')",
      )
      .all()
      .map((r) => `${r.key}:${r.generation ?? 1}`);
    return reconcileInterruptedApplies(app, fs, { abandonedGenerations: keys });
  }
  return reconcileInterruptedApplies(app, fs, {
    abandonedKeys: opts.abandonedKeys,
    abandonedTokens: opts.abandonedTokens,
    abandonedGenerations: opts.abandonedGenerations,
  });
}

function applyAggregateInner(
  app: AppDatabase,
  aggregateId: string,
  input: {
    fs: IntegrationFs;
    idempotencyKey: string;
    expectedRevision: string;
    workspaceRoot?: string;
  },
): AggregateRecord {
  // Startup recovery first: an interrupted operation must be classified
  // against observed bytes before any replay decision or new write.
  reconcileInterruptedApplies(app, input.fs);
  const expectedEvidenceEpoch = evidenceEpoch(app, aggregateId);
  // Phase 1 (committed): durable journal intents before any fs write.
  const agg = withWriteTransaction(app, () => {
    const prior = intentLookup(
      app,
      'apply',
      input.idempotencyKey,
      aggregateId,
      input.expectedRevision,
    );
    let retrying = false;
    if (prior) {
      const op = app
        .statement<{ state: string; attempt_no: number }>(
          'SELECT state, attempt_no FROM integration_apply_operations WHERE key = ?',
        )
        .get(input.idempotencyKey);
      if (op?.state === 'applied') {
        return prior;
      }
      if (op?.state === 'rolled-back') {
        retrying = true;
        // Reconciled terminal state: this key may be retried as a new
        // attempt; the prior attempt's journal rows stay as audit.
        const retryToken = randomUUID();
        app
          .statement(
            "UPDATE integration_apply_operations SET state = 'in-progress', attempt_no = attempt_no + 1, generation = generation + 1, owner_token = ?, finished_at = NULL WHERE key = ?",
          )
          .run(retryToken, input.idempotencyKey);
        app
          .statement(
            `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at) VALUES (?, 'in-progress', (SELECT generation FROM integration_apply_operations WHERE key = ?), ?, (SELECT attempt_no FROM integration_apply_operations WHERE key = ?), ?)
          ON CONFLICT(key) DO UPDATE SET state = 'in-progress', generation = excluded.generation, owner_token = excluded.owner_token, attempt_no = excluded.attempt_no, updated_at = excluded.updated_at`,
          )
          .run(input.idempotencyKey, input.idempotencyKey, retryToken, input.idempotencyKey, now());
        // The retry is a new attempt under the same key; acceptance
        // authority is re-validated below (status/revision/evidence).
        // Fall through to the normal validation instead of throwing.
      } else {
        throw new Error(
          `apply key ${input.idempotencyKey} already reserved (state ${op?.state ?? 'unknown'}); only the phase-1 owner may perform effects — reconcile or re-accept with a new key`,
        );
      }
    }
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'accepted') {
      throw new Error(
        `aggregate ${aggregateId} is ${agg.status}; only an accepted aggregate can be applied`,
      );
    }
    if (input.expectedRevision !== agg.revision) {
      throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    }
    assertStillAuthorized(app, agg, expectedEvidenceEpoch);
    // Reserve the apply intent in phase 1, before any filesystem effect,
    // so two aggregates sharing a key cannot both write.
    // An uncertain path blocks every aggregate in the session, not only
    // this one: a second writer must not overwrite unreconciled state.
    // Checked before reserving the operation so a refusal leaves no
    // in-flight record behind.
    const sessionUncertain =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_apply_journal j JOIN integration_aggregates a ON a.id = j.aggregate_id WHERE a.session_id = ? AND j.state = 'uncertain'",
        )
        .get(agg.sessionId)?.n ?? 0;
    if (sessionUncertain) {
      throw new Error(
        `session ${agg.sessionId} has ${sessionUncertain} uncertain apply path(s); reconcile before applying`,
      );
    }
    // Re-check after reconciliation: no second writer proceeds while
    // any other operation is in flight or uncertain.
    const otherInFlight =
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM integration_apply_operations WHERE state IN ('in-progress', 'uncertain') AND key != ?",
        )
        .get(input.idempotencyKey)?.n ?? 0;
    if (otherInFlight) {
      throw new Error(
        `another apply operation is in flight or uncertain; reconcile it before applying`,
      );
    }
    if (!retrying) {
      recordIntent(app, 'apply', input.idempotencyKey, aggregateId, agg.revision, agg.digest);
      const ownerToken = randomUUID();
      app
        .statement(
          `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at)
        VALUES (?, ?, ?, ?, ?, 'in-progress', ?, ?, ?)`,
        )
        .run(
          input.idempotencyKey,
          aggregateId,
          agg.sessionId,
          agg.revision,
          agg.digest,
          input.workspaceRoot ?? null,
          ownerToken,
          now(),
        );
      app
        .statement(
          `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at) VALUES (?, 'in-progress', 1, ?, 1, ?)`,
        )
        .run(input.idempotencyKey, ownerToken, now());
    }
    const unresolved = app
      .statement<{ rel_path: string; state: string; preimage_json: string }>(
        "SELECT rel_path, state, preimage_json FROM integration_apply_journal WHERE aggregate_id = ? AND state IN ('pending','uncertain','blocked')",
      )
      .all(aggregateId);
    if (unresolved.length) {
      const reconcilable = unresolved.filter(
        (r) =>
          r.state === 'blocked' &&
          input.fs.read(r.rel_path) === parse<string | null>(r.preimage_json, null),
      );
      if (reconcilable.length !== unresolved.length) {
        throw new Error(
          `aggregate ${aggregateId} has unresolved apply journal entries; reconcile before re-applying`,
        );
      }
      app
        .statement(
          "DELETE FROM integration_apply_journal WHERE aggregate_id = ? AND state = 'blocked' AND (op_key IS NULL OR op_key = ?)",
        )
        .run(aggregateId, input.idempotencyKey);
    }
    for (const [path, post] of Object.entries(sortedTree(agg.postimages))) {
      assertSafePath(path);
      const attemptRow = app
        .statement<{ attempt_no: number; generation: number }>(
          'SELECT attempt_no, generation FROM integration_apply_operations WHERE key = ?',
        )
        .get(input.idempotencyKey);
      const attemptNo = attemptRow?.attempt_no ?? 1,
        generation = attemptRow?.generation ?? 1;
      app
        .statement(
          `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, generation, created_at)
        VALUES (?, ?, 'intent', ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          aggregateId,
          path,
          JSON.stringify(agg.preimages[path] ?? null),
          JSON.stringify(post),
          input.idempotencyKey,
          attemptNo,
          generation,
          now(),
        );
    }
    return agg;
  });
  // Prior-replay: a previously applied key returns the prior aggregate
  // without performing any filesystem effect.
  if (agg.status === 'applied') {
    return agg;
  }
  // The apply intent is already reserved; do not reserve it again.
  // Phase 2 (outside any transaction): guarded writes with verification.
  // Every attempted path is classified from observed bytes on failure:
  // postimage observed -> uncertain (possibly mutated then threw);
  // preimage observed -> safely rolled back; anything else (external
  // edit) -> uncertain and never overwritten.
  const attempted: string[] = [];
  const uncertain = new Set<string>();
  try {
    for (const [path, post] of Object.entries(sortedTree(agg.postimages))) {
      const pre = agg.preimages[path] ?? null;
      if (input.fs.read(path) !== pre) {
        // Invalidate the acceptance: the original changed since review, so
        // the reviewed authority no longer holds. Preserve the journal as
        // audit (no deletion) so reconciliation can see the blocked path.
        const ownerRow = app
          .statement<{ owner_token: string | null; attempt_no: number; generation: number }>(
            'SELECT owner_token, attempt_no, generation FROM integration_apply_operations WHERE key = ?',
          )
          .get(input.idempotencyKey);
        withWriteTransaction(app, () => {
          app
            .statement(
              "UPDATE integration_apply_journal SET state = 'blocked' WHERE aggregate_id = ? AND rel_path = ? AND op_key = ? AND attempt_no = ? AND generation = ?",
            )
            .run(
              aggregateId,
              path,
              input.idempotencyKey,
              ownerRow!.attempt_no,
              ownerRow!.generation,
            );
          app
            .statement(
              "UPDATE integration_aggregates SET status = 'frozen', updated_at = ? WHERE id = ?",
            )
            .run(now(), aggregateId);
          bumpEvidenceEpoch(app, aggregateId);
          app
            .statement(
              "UPDATE integration_apply_operations SET state = 'blocked', finished_at = ? WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = 'in-progress'",
            )
            .run(
              now(),
              input.idempotencyKey,
              ownerRow!.owner_token,
              ownerRow!.attempt_no,
              ownerRow!.generation,
            );
        });
        throw new Error(
          `preimage mismatch for ${path}: original changed since review; re-review required`,
        );
      }
      attempted.push(path);
      if (post === null) {
        input.fs.remove(path);
      } else {
        input.fs.write(path, post);
      }
      if (input.fs.read(path) !== post) {
        uncertain.add(path);
        throw new Error(`postimage verification failed for ${path}`);
      }
    }
  } catch (error) {
    for (const path of [...attempted].reverse()) {
      const post = agg.postimages[path] ?? null,
        pre = agg.preimages[path] ?? null;
      const observed = input.fs.read(path);
      if (observed === pre) {
        continue;
      } // mutation never landed; safely rolled back
      if (observed !== post) {
        uncertain.add(path);
        continue;
      } // external edit: preserve it
      try {
        if (pre === null) {
          input.fs.remove(path);
        } else {
          input.fs.write(path, pre);
        }
      } catch {
        uncertain.add(path);
        continue;
      }
      if (input.fs.read(path) !== pre) {
        uncertain.add(path);
      }
    }
    const ownerRow = app
      .statement<{ owner_token: string | null; attempt_no: number; generation: number }>(
        'SELECT owner_token, attempt_no, generation FROM integration_apply_operations WHERE key = ?',
      )
      .get(input.idempotencyKey);
    withWriteTransaction(app, () => {
      app
        .statement(
          "UPDATE integration_apply_journal SET state = 'rolled_back' WHERE aggregate_id = ? AND state = 'pending' AND op_key = ? AND attempt_no = ? AND generation = ?",
        )
        .run(aggregateId, input.idempotencyKey, ownerRow!.attempt_no, ownerRow!.generation);
      for (const p of uncertain) {
        app
          .statement(
            "UPDATE integration_apply_journal SET state = 'uncertain' WHERE aggregate_id = ? AND rel_path = ? AND op_key = ? AND attempt_no = ? AND generation = ?",
          )
          .run(aggregateId, p, input.idempotencyKey, ownerRow!.attempt_no, ownerRow!.generation);
      }
      if (uncertain.size) {
        app
          .statement(
            "UPDATE integration_apply_operations SET state = 'uncertain', finished_at = ? WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = 'in-progress'",
          )
          .run(
            now(),
            input.idempotencyKey,
            ownerRow!.owner_token,
            ownerRow!.attempt_no,
            ownerRow!.generation,
          );
      } else {
        app
          .statement(
            "UPDATE integration_apply_operations SET state = 'rolled-back', finished_at = ? WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = 'in-progress'",
          )
          .run(
            now(),
            input.idempotencyKey,
            ownerRow!.owner_token,
            ownerRow!.attempt_no,
            ownerRow!.generation,
          );
      }
    });
    throw error;
  }
  const ownerRow = app
    .statement<{ owner_token: string | null; attempt_no: number; generation: number }>(
      'SELECT owner_token, attempt_no, generation FROM integration_apply_operations WHERE key = ?',
    )
    .get(input.idempotencyKey);
  return withWriteTransaction(app, () => {
    app
      .statement(
        "UPDATE integration_apply_journal SET state = 'applied' WHERE aggregate_id = ? AND state = 'pending' AND op_key = ? AND attempt_no = ? AND generation = ?",
      )
      .run(aggregateId, input.idempotencyKey, ownerRow!.attempt_no, ownerRow!.generation);
    app
      .statement(
        "UPDATE integration_aggregates SET status = 'applied', idempotency_key = ?, updated_at = ? WHERE id = ?",
      )
      .run(`apply:${input.idempotencyKey}`, now(), aggregateId);
    app
      .statement(
        "UPDATE integration_apply_operations SET state = 'applied', finished_at = ? WHERE key = ? AND owner_token IS ? AND attempt_no = ? AND generation = ? AND state = 'in-progress'",
      )
      .run(
        now(),
        input.idempotencyKey,
        ownerRow!.owner_token,
        ownerRow!.attempt_no,
        ownerRow!.generation,
      );
    return getAggregate(app, aggregateId);
  });
}

/** Report journal state; uncertain/blocked paths remain blocked until
 *  an operator reconciles them against the recorded pre/postimages. */
export function applyJournalState(app: AppDatabase, aggregateId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of app
    .statement<{ rel_path: string; state: string }>(
      'SELECT rel_path, state FROM integration_apply_journal WHERE aggregate_id = ? ORDER BY id',
    )
    .all(aggregateId)) {
    out[r.rel_path] = r.state;
  }
  return out;
}
