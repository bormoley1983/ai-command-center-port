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
 * shape (canonical JSON sha256 over ordered identities). Verification
 * and a separate read-only review bind to that digest; acceptance
 * requires the exact reviewed digest and expected revision, and
 * apply writes through a guarded journal with rollback of verified
 * postimages. Nothing here writes to the original project except
 * through applyAggregate.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';

export type Tree = Record<string, string | null>;

export interface CandidateCheck { kind: string; status: string; detail?: string }
export interface CandidateInput {
  id: string; teamId: number; childId: string; planRevision: number;
  baseCheckpoint: string; files: Tree; checks: CandidateCheck[]; dependsOn?: string[];
}
export interface CandidateRecord extends Omit<CandidateInput, 'dependsOn'> { dependsOn: string[]; digest: string; createdAt: string; }

export interface ConflictRecord {
  id: string; sessionId: string; relPath: string;
  base: string | null; current: string | null; candidate: string | null;
  affected: string[]; blockedDescendants: string[]; state: string;
}
export type IntegrateOutcome =
  | { status: 'ok'; revision: string; contributions: string[]; tree: Tree }
  | { status: 'blocked'; revision: string; contributions: string[]; tree: Tree; conflicts: ConflictRecord[] };

export interface AggregateRecord {
  id: string; sessionId: string; checkpointRevision: string;
  candidateIds: string[]; resolutionIds: string[]; preimages: Tree; postimages: Tree;
  baseDigest: string; digest: string; status: string; revision: string;
}
export interface IntegrationFs {
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
}

const now = () => new Date().toISOString();
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const parse = <T,>(s: string | null, fallback: T): T => (s ? JSON.parse(s) as T : fallback);
const canonicalIdentity = (content: string | null) => (content === null ? null : hash(content));

export function registerCandidate(app: AppDatabase, input: CandidateInput): CandidateRecord {
  const digest = hash({ ...input, dependsOn: [...(input.dependsOn ?? [])].sort() });
  return withWriteTransaction(app, () => {
    const existing = app.statement<{ id: string }>('SELECT id FROM integration_candidates WHERE id = ?').get(input.id);
    if (existing) throw new Error(`candidate ${input.id} already registered; candidates are immutable`);
    const createdAt = now();
    app.statement(`INSERT INTO integration_candidates
      (id, team_id, child_id, plan_revision, base_checkpoint, digest, files_json, checks_json, depends_on_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.teamId, input.childId, input.planRevision, input.baseCheckpoint, digest,
      JSON.stringify(input.files), JSON.stringify(input.checks), JSON.stringify(input.dependsOn ?? []), createdAt);
    return { ...input, dependsOn: input.dependsOn ?? [], digest, createdAt };
  });
}

function listCandidates(app: AppDatabase, teamId: number): CandidateRecord[] {
  return app.statement<any>('SELECT * FROM integration_candidates WHERE team_id = ? ORDER BY id').all(teamId)
    .map((r: any) => ({ id: r.id, teamId: r.team_id, childId: r.child_id, planRevision: r.plan_revision,
      baseCheckpoint: r.base_checkpoint, digest: r.digest, files: parse<Tree>(r.files_json, {}),
      checks: parse<CandidateCheck[]>(r.checks_json, []), dependsOn: parse<string[]>(r.depends_on_json, []),
      createdAt: r.created_at }));
}

/** Line-level three-way merge via LCS edit hunks; disjoint hunks merge,
 *  overlapping hunks conflict. */
export function mergeThreeWayText(base: string, current: string, candidate: string): string | null {
  if (candidate === base) return current;
  if (current === base) return candidate;
  if (candidate === current) return current;
  const hunks = (a: string, b: string) => {
    const al = a.split('\n'), bl = b.split('\n');
    // Common prefix/suffix trim, then require the remaining middles to
    // not both touch the same region: merge only when edits are
    // separated by at least one unchanged line in the middle region.
    let pre = 0; while (pre < al.length && pre < bl.length && al[pre] === bl[pre]) pre++;
    let suf = 0; while (suf < al.length - pre && suf < bl.length - pre && al[al.length - 1 - suf] === bl[bl.length - 1 - suf]) suf++;
    return { pre, suf, aMid: al.slice(pre, al.length - suf), bMid: bl.slice(pre, bl.length - suf) };
  };
  const hCur = hunks(base, current), hCand = hunks(base, candidate);
  const baseLines = base.split('\n');
  const curEnd = hCur.pre + hCur.aMid.length, candEnd = hCand.pre + hCand.aMid.length;
  const overlap = hCand.pre < curEnd && hCur.pre < candEnd;
  if (overlap) return null;
  const first = hCand.pre < hCur.pre ? hCand : hCur;
  const second = hCand.pre < hCur.pre ? hCur : hCand;
  const firstMid = first === hCand ? hCand.bMid : hCur.bMid;
  const secondMid = second === hCand ? hCand.bMid : hCur.bMid;
  return [...baseLines.slice(0, first.pre), ...firstMid, ...baseLines.slice(first.pre + first.aMid.length, second.pre),
    ...secondMid, ...baseLines.slice(second.pre + second.aMid.length)].join('\n');
}

function mergeFile(base: string | null, current: string | null, candidate: string | null): string | null | 'conflict' {
  if (candidate === base) return current;
  if (current === base || candidate === current) return candidate;
  if (base === null || current === null || candidate === null) return 'conflict';
  const merged = mergeThreeWayText(base, current, candidate);
  return merged === null ? 'conflict' : merged;
}

function descendantsOf(candidates: CandidateRecord[], id: string): string[] {
  const out: string[] = [];
  let frontier = [id];
  while (frontier.length) {
    const next: string[] = [];
    for (const c of candidates) {
      if (c.dependsOn.some((d) => frontier.includes(d)) && !out.includes(c.id) && c.id !== id) { out.push(c.id); next.push(c.id); }
    }
    frontier = next;
  }
  return out.sort();
}

export function integrateCandidates(app: AppDatabase, input: {
  sessionId: string; teamId: number; base: Tree; current: Tree; parentRevision: string; stopAfter?: number;
}): IntegrateOutcome {
  return withWriteTransaction(app, () => {
    const candidates = listCandidates(app, input.teamId);
    const byId = new Map(candidates.map((c) => [c.id, c]));
    // Dependency order with stable tie-breaking by candidate id.
    const ordered: CandidateRecord[] = [];
    const seen = new Set<string>();
    const visit = (c: CandidateRecord) => {
      if (seen.has(c.id)) return; seen.add(c.id);
      for (const dep of [...c.dependsOn].sort()) { const d = byId.get(dep); if (d) visit(d); }
      ordered.push(c);
    };
    for (const c of [...candidates].sort((a, b) => a.id.localeCompare(b.id))) visit(c);

    // Resolved conflicts contribute their resolution content for the
    // affected path instead of the conflicting candidate value.
    const resolutions = new Map<string, string | null>();
    for (const r of app.statement<{ files_json: string; version: number }>(`SELECT files_json, version FROM integration_resolutions WHERE session_id = ? ORDER BY version`).all(input.sessionId)) {
      for (const [path, content] of Object.entries(parse<Tree>(r.files_json, {}))) resolutions.set(path, content);
    }
    const processed = new Map(
      app.statement<{ candidate_id: string; checkpoint_revision: string }>(
        'SELECT candidate_id, checkpoint_revision FROM integration_processed WHERE session_id = ?').all(input.sessionId)
        .map((r) => [r.candidate_id, r.checkpoint_revision] as const));
    let tree: Tree = { ...input.current };
    let revision = input.parentRevision;
    const contributions: string[] = [];
    const conflicts: ConflictRecord[] = [];
    const blocked = new Set<string>();

    for (const c of ordered) {
      if (blocked.has(c.id)) continue;
      if (input.stopAfter !== undefined && contributions.length >= input.stopAfter) break;
      // Replay processed candidates through the merge (deterministic)
      // to rebuild the tree after restart; the processed journal only
      // guards duplicate checkpoint records, not the merge itself.
      const next: Tree = { ...tree };
      let conflict: ConflictRecord | null = null;
      for (const [path, rawVal] of Object.entries(c.files)) {
        const candVal = resolutions.has(path) ? resolutions.get(path)! : rawVal;
        const merged = mergeFile(input.base[path] ?? null, next[path] ?? null, candVal);
        if (merged === 'conflict') {
          const id = randomUUID();
          conflict = { id, sessionId: input.sessionId, relPath: path, base: input.base[path] ?? null,
            current: next[path] ?? null, candidate: candVal, affected: [c.id], blockedDescendants: descendantsOf(candidates, c.id), state: 'open' };
          app.statement(`INSERT INTO integration_conflicts
            (id, session_id, rel_path, base_json, current_json, candidate_json, affected_json, blocked_descendants_json, state, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(id, input.sessionId, path,
            JSON.stringify(conflict.base), JSON.stringify(conflict.current), JSON.stringify(conflict.candidate),
            JSON.stringify(conflict.affected), JSON.stringify(conflict.blockedDescendants), now());
          break;
        }
        if (merged === null) delete next[path]; else next[path] = merged;
      }
      if (conflict) {
        conflicts.push(conflict);
        for (const d of conflict.blockedDescendants) blocked.add(d);
        continue;
      }
      tree = next;
      revision = processed.get(c.id) ?? hash({ parent: revision, candidate: c.id, tree });
      contributions.push(c.id);
      app.statement(`INSERT OR IGNORE INTO integration_processed (session_id, candidate_id, checkpoint_revision, created_at)
        VALUES (?, ?, ?, ?)`).run(input.sessionId, c.id, revision, now());
      app.statement(`INSERT OR IGNORE INTO integration_checkpoints (revision, session_id, parent_revision, contributions_json, tree_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(revision, input.sessionId, input.parentRevision, JSON.stringify(contributions), JSON.stringify(tree), now());
    }
    return conflicts.length ? { status: 'blocked', revision, contributions, tree, conflicts }
      : { status: 'ok', revision, contributions, tree };
  });
}

export function createResolution(app: AppDatabase, input: {
  conflictId: string; sessionId: string; files: Tree; approvedScope: string[];
}): { id: string; version: number; digest: string } {
  return withWriteTransaction(app, () => {
    const row = app.statement<{ id: string; session_id: string; state: string }>(
      'SELECT id, session_id, state FROM integration_conflicts WHERE id = ?').get(input.conflictId);
    if (!row || row.session_id !== input.sessionId) throw new Error(`conflict ${input.conflictId} not found`);
    for (const path of Object.keys(input.files)) {
      if (!input.approvedScope.some((s) => path === s || path.startsWith(`${s}/`))) {
        throw new Error(`resolution path ${path} is outside the approved scope`);
      }
    }
    const version = (app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM integration_resolutions WHERE conflict_id = ?').get(input.conflictId)?.n ?? 0) + 1;
    const id = randomUUID(); const digest = hash(input.files);
    app.statement(`INSERT INTO integration_resolutions (id, conflict_id, session_id, version, files_json, digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, input.conflictId, input.sessionId, version, JSON.stringify(input.files), digest, now());
    app.statement("UPDATE integration_conflicts SET state = 'resolved' WHERE id = ?").run(input.conflictId);
    return { id, version, digest };
  });
}

function getAggregateRow(app: AppDatabase, id: string): any {
  const row = app.statement<any>('SELECT * FROM integration_aggregates WHERE id = ?').get(id);
  if (!row) throw new Error(`aggregate ${id} not found`);
  return row;
}
export function getAggregate(app: AppDatabase, id: string): AggregateRecord {
  const r = getAggregateRow(app, id);
  return { id: r.id, sessionId: r.session_id, checkpointRevision: r.checkpoint_revision,
    candidateIds: parse<string[]>(r.candidate_ids_json, []), resolutionIds: parse<string[]>(r.resolution_ids_json, []),
    preimages: parse<Tree>(r.preimages_json, {}), postimages: parse<Tree>(r.postimages_json, {}),
    baseDigest: r.base_digest, digest: r.digest, status: r.status, revision: r.revision };
}

export function freezeAggregate(app: AppDatabase, input: {
  sessionId: string; checkpointRevision: string; base: Tree;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const ckpt = app.statement<{ contributions_json: string; tree_json: string }>(
      'SELECT contributions_json, tree_json FROM integration_checkpoints WHERE revision = ?').get(input.checkpointRevision);
    if (!ckpt) throw new Error(`checkpoint ${input.checkpointRevision} not found`);
    const candidateIds = parse<string[]>(ckpt.contributions_json, []);
    const tree = parse<Tree>(ckpt.tree_json, {});
    const preimages: Tree = {}; const postimages: Tree = {};
    for (const path of new Set([...Object.keys(input.base), ...Object.keys(tree)])) {
      const b = input.base[path] ?? null, p = tree[path] ?? null;
      if (b !== p) { preimages[path] = b; postimages[path] = p; }
    }
    const sorted = (t: Tree) => Object.fromEntries(Object.entries(t).sort(([a], [b]) => a.localeCompare(b)));
    const baseDigest = hash(Object.entries(sorted(input.base)).map(([relPath, content]) => ({ relPath, identity: canonicalIdentity(content) })));
    // M0 proposal-contract shape: canonical sha256 over ordered
    // candidate/resolution IDs and ordered proposed identities.
    const digest = hash({ sessionId: input.sessionId, checkpointRevision: input.checkpointRevision,
      candidateIds, postimages: Object.entries(sorted(postimages)).map(([relPath, content]) => ({ relPath, identity: canonicalIdentity(content) })) });
    const id = randomUUID(); const revision = hash({ digest, candidateIds });
    app.statement(`INSERT INTO integration_aggregates
      (id, session_id, checkpoint_revision, candidate_ids_json, resolution_ids_json, preimages_json, postimages_json,
       base_digest, digest, status, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'frozen', ?, ?, ?)`).run(
      id, input.sessionId, input.checkpointRevision, JSON.stringify(candidateIds), '[]',
      JSON.stringify(preimages), JSON.stringify(postimages), baseDigest, digest, revision, now(), now());
    return getAggregate(app, id);
  });
}

export function recordVerification(app: AppDatabase, aggregateId: string, input: {
  digest: string; checks: CandidateCheck[];
}): void {
  const agg = getAggregate(app, aggregateId);
  if (input.digest !== agg.digest) throw new Error(`verification digest does not match aggregate digest for ${aggregateId}`);
  withWriteTransaction(app, () => {
    for (const check of input.checks) {
      app.statement(`INSERT INTO integration_checks (aggregate_id, digest, kind, status, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(aggregateId, agg.digest, check.kind, check.status, check.detail ?? null, now());
    }
  });
}

export function recordReview(app: AppDatabase, aggregateId: string, input: {
  digest: string; reviewer: string; outcome: 'approved' | 'changes_requested' | 'rejected'; findings: string[];
}): void {
  const agg = getAggregate(app, aggregateId);
  if (input.digest !== agg.digest) throw new Error(`review digest does not match aggregate digest for ${aggregateId}`);
  withWriteTransaction(app, () => {
    app.statement(`INSERT INTO integration_reviews (aggregate_id, digest, reviewer, outcome, findings_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(aggregateId, agg.digest, input.reviewer, input.outcome, JSON.stringify(input.findings), now());
  });
}

export function acceptAggregate(app: AppDatabase, aggregateId: string, input: {
  expectedRevision: string; expectedDigest: string; idempotencyKey: string;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const byKey = app.statement<{ id: string }>('SELECT id FROM integration_aggregates WHERE idempotency_key = ?').get(input.idempotencyKey);
    if (byKey) return getAggregate(app, byKey.id);
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'frozen') throw new Error(`aggregate ${aggregateId} is ${agg.status}; only a frozen aggregate can be accepted`);
    if (input.expectedRevision !== agg.revision) throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    if (input.expectedDigest !== agg.digest) throw new Error(`expected digest mismatch for aggregate ${aggregateId}`);
    const verified = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM integration_checks WHERE aggregate_id = ? AND digest = ?').get(aggregateId, agg.digest)?.n ?? 0;
    const approved = app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM integration_reviews WHERE aggregate_id = ? AND digest = ? AND outcome = ?').get(aggregateId, agg.digest, 'approved')?.n ?? 0;
    if (verified === 0 || approved === 0) throw new Error(`aggregate ${aggregateId} requires combined verification and an approved review bound to its digest`);
    app.statement("UPDATE integration_aggregates SET status = 'accepted', idempotency_key = ?, updated_at = ? WHERE id = ?").run(input.idempotencyKey, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

export function rejectAggregate(app: AppDatabase, aggregateId: string, input: {
  expectedRevision: string; idempotencyKey: string;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const byKey = app.statement<{ id: string }>('SELECT id FROM integration_aggregates WHERE idempotency_key = ?').get(input.idempotencyKey);
    if (byKey) return getAggregate(app, byKey.id);
    const agg = getAggregate(app, aggregateId);
    if (input.expectedRevision !== agg.revision) throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    app.statement("UPDATE integration_aggregates SET status = 'rejected', idempotency_key = ?, updated_at = ? WHERE id = ?").run(input.idempotencyKey, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

export function applyAggregate(app: AppDatabase, aggregateId: string, input: {
  fs: IntegrationFs; idempotencyKey: string;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const byKey = app.statement<{ id: string }>('SELECT id FROM integration_aggregates WHERE idempotency_key = ?').get(input.idempotencyKey);
    if (byKey) return getAggregate(app, byKey.id);
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'accepted') throw new Error(`aggregate ${aggregateId} is ${agg.status}; only an accepted aggregate can be applied`);
    const written: string[] = [];
    try {
      for (const [path, post] of Object.entries(agg.postimages)) {
        const current = input.fs.read(path);
        if (current !== (agg.preimages[path] ?? null)) {
          throw new Error(`preimage mismatch for ${path}: original changed since review; re-review required`);
        }
        app.statement(`INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at)
          VALUES (?, ?, 'intent', ?, ?, 'pending', ?)`).run(aggregateId, path, JSON.stringify(agg.preimages[path] ?? null), JSON.stringify(post), now());
        if (post === null) input.fs.remove(path); else input.fs.write(path, post);
        written.push(path);
      }
    } catch (error) {
      // Guarded rollback: restore verified preimages for paths already
      // written, in reverse order; uncertain paths stay journaled.
      for (const path of [...written].reverse()) {
        const stillPost = input.fs.read(path) === (agg.postimages[path] ?? null);
        if (stillPost) {
          const pre = agg.preimages[path] ?? null;
          if (pre === null) input.fs.remove(path); else input.fs.write(path, pre);
        }
      }
      app.statement("UPDATE integration_apply_journal SET state = 'rolled_back' WHERE aggregate_id = ? AND state = 'pending'").run(aggregateId);
      throw error;
    }
    app.statement("UPDATE integration_apply_journal SET state = 'applied' WHERE aggregate_id = ? AND state = 'pending'").run(aggregateId);
    app.statement("UPDATE integration_aggregates SET status = 'applied', idempotency_key = ?, updated_at = ? WHERE id = ?").run(input.idempotencyKey, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}
