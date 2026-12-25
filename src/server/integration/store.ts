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
const sortedTree = (t: Tree) => Object.fromEntries(Object.entries(t).sort(([a], [b]) => a.localeCompare(b)));
const identities = (t: Tree) => Object.entries(sortedTree(t)).map(([relPath, content]) => ({ relPath, identity: canonicalIdentity(content) }));

export function assertSafePath(path: string): void {
  if (!path || path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path) ||
      path.split(/[\\/]/).some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`unsafe path: ${path}`);
  }
}
function assertTree(tree: Tree, what: string): void {
  for (const [path, content] of Object.entries(tree)) {
    assertSafePath(path);
    if (content !== null && typeof content !== 'string') throw new Error(`${what} value for ${path} must be string or null`);
  }
}

export function registerCandidate(app: AppDatabase, input: CandidateInput): CandidateRecord {
  if (!input.id || !input.childId || !Number.isInteger(input.planRevision) || input.planRevision < 0 || !Number.isInteger(input.teamId)) {
    throw new Error('candidate requires id, childId, integer teamId and non-negative integer planRevision');
  }
  assertTree(input.files, 'candidate files');
  for (const dep of input.dependsOn ?? []) if (!dep || dep === input.id) throw new Error(`invalid dependency ${dep} for candidate ${input.id}`);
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

interface Hunk { pre: number; aMid: string[]; bMid: string[] }
function hunks(a: string, b: string): Hunk {
  const al = a.split('\n'), bl = b.split('\n');
  let pre = 0; while (pre < al.length && pre < bl.length && al[pre] === bl[pre]) pre++;
  let suf = 0; while (suf < al.length - pre && suf < bl.length - pre && al[al.length - 1 - suf] === bl[bl.length - 1 - suf]) suf++;
  return { pre, aMid: al.slice(pre, al.length - suf), bMid: bl.slice(pre, bl.length - suf) };
}

/** Line-level three-way merge. Disjoint edits merge; overlapping edits,
 *  two insertions at the same gap, and an insertion at the boundary of
 *  a non-insertion edit are ambiguous and conflict. */
export function mergeThreeWayText(base: string, current: string, candidate: string): string | null {
  if (candidate === base) return current;
  if (current === base) return candidate;
  if (candidate === current) return current;
  const hCur = hunks(base, current), hCand = hunks(base, candidate);
  const curEnd = hCur.pre + hCur.aMid.length, candEnd = hCand.pre + hCand.aMid.length;
  const curIns = hCur.aMid.length === 0, candIns = hCand.aMid.length === 0;
  if (curIns && candIns && hCur.pre === hCand.pre) return null; // same-gap insertions
  if (curIns && hCand.pre <= hCur.pre && hCur.pre < candEnd) return null; // insertion inside/at start of edit
  if (candIns && hCur.pre <= hCand.pre && hCand.pre < curEnd) return null;
  if (hCand.pre < curEnd && hCur.pre < candEnd) return null;
  const first = hCand.pre < hCur.pre ? hCand : hCur;
  const second = hCand.pre < hCur.pre ? hCur : hCand;
  const firstMid = first === hCand ? hCand.bMid : hCur.bMid;
  const secondMid = second === hCand ? hCand.bMid : hCur.bMid;
  const baseLines = base.split('\n');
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

export interface IntegrateInput {
  sessionId: string; teamId: number; base: Tree; current: Tree; parentRevision: string;
  stopAfter?: number; planRevision?: number; candidateIds?: string[];
}

function orderCandidates(candidates: CandidateRecord[], input: IntegrateInput): CandidateRecord[] {
  if (input.planRevision !== undefined) {
    for (const c of candidates) if (c.planRevision !== input.planRevision) throw new Error(`candidate ${c.id} plan revision ${c.planRevision} does not match requested ${input.planRevision}`);
  }
  const eligible = input.candidateIds ? candidates.filter((c) => input.candidateIds!.includes(c.id)) : candidates;
  if (input.candidateIds) {
    const missing = input.candidateIds.filter((id) => !eligible.some((c) => c.id === id));
    if (missing.length) throw new Error(`unknown candidate ids: ${missing.join(', ')}`);
  }
  const byId = new Map(eligible.map((c) => [c.id, c]));
  for (const c of eligible) for (const dep of c.dependsOn) {
    if (!byId.has(dep)) throw new Error(`candidate ${c.id} depends on unknown or ineligible candidate ${dep}`);
  }
  const ordered: CandidateRecord[] = []; const state = new Map<string, 'visiting' | 'done'>();
  const visit = (c: CandidateRecord): void => {
    if (state.get(c.id) === 'done') return;
    if (state.get(c.id) === 'visiting') throw new Error(`dependency cycle involving candidate ${c.id}`);
    state.set(c.id, 'visiting');
    for (const dep of [...c.dependsOn].sort()) visit(byId.get(dep)!);
    state.set(c.id, 'done'); ordered.push(c);
  };
  for (const c of [...eligible].sort((a, b) => a.id.localeCompare(b.id))) visit(c);
  return ordered;
}

export function integrateCandidates(app: AppDatabase, input: IntegrateInput): IntegrateOutcome {
  assertTree(input.base, 'base'); assertTree(input.current, 'current');
  return withWriteTransaction(app, () => {
    const candidates = listCandidates(app, input.teamId);
    const ordered = orderCandidates(candidates, input);
    // Resolutions bound to this session whose recorded base still matches
    // the integration base; a changed base invalidates them.
    const resolutions = new Map<string, string | null>();
    const resolutionRows = app.statement<any>(`SELECT * FROM integration_resolutions WHERE session_id = ? ORDER BY version`).all(input.sessionId);
    for (const r of resolutionRows) {
      const conflict = app.statement<{ base_json: string }>('SELECT base_json FROM integration_conflicts WHERE id = ?').get(r.conflict_id);
      const relPath = Object.keys(parse<Tree>(r.files_json, {}))[0];
      if (relPath && conflict && (input.base[relPath] ?? null) === parse<string | null>(conflict.base_json, null)) {
        for (const [path, content] of Object.entries(parse<Tree>(r.files_json, {}))) resolutions.set(path, content);
      }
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
      const next: Tree = { ...tree };
      let conflict: ConflictRecord | null = null;
      for (const [path, rawVal] of Object.entries(c.files)) {
        const candVal = resolutions.has(path) ? resolutions.get(path)! : rawVal;
        const merged = mergeFile(input.base[path] ?? null, next[path] ?? null, candVal);
        if (merged === 'conflict') {
          const baseV = input.base[path] ?? null, currentV = next[path] ?? null;
          const existing = app.statement<any>(`SELECT * FROM integration_conflicts WHERE session_id = ? AND rel_path = ? AND base_json = ? AND current_json = ? AND candidate_json = ?`).get(
            input.sessionId, path, JSON.stringify(baseV), JSON.stringify(currentV), JSON.stringify(candVal));
          if (existing) {
            conflict = { id: existing.id, sessionId: input.sessionId, relPath: path, base: baseV, current: currentV, candidate: candVal,
              affected: parse<string[]>(existing.affected_json, [c.id]), blockedDescendants: parse<string[]>(existing.blocked_descendants_json, []), state: existing.state };
          } else {
            const id = randomUUID();
            conflict = { id, sessionId: input.sessionId, relPath: path, base: baseV, current: currentV, candidate: candVal,
              affected: [c.id], blockedDescendants: descendantsOf(ordered, c.id), state: 'open' };
            app.statement(`INSERT INTO integration_conflicts
              (id, session_id, rel_path, base_json, current_json, candidate_json, affected_json, blocked_descendants_json, state, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(id, input.sessionId, path,
              JSON.stringify(conflict.base), JSON.stringify(conflict.current), JSON.stringify(conflict.candidate),
              JSON.stringify(conflict.affected), JSON.stringify(conflict.blockedDescendants), now());
          }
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

/** Scheduler-facing composer contract: compose(input) -> checkpoint outcome. */
export function composeCheckpoint(app: AppDatabase, input: IntegrateInput): IntegrateOutcome {
  return integrateCandidates(app, input);
}

export function createResolution(app: AppDatabase, input: {
  conflictId: string; sessionId: string; files: Tree; approvedScope: string[];
}): { id: string; version: number; digest: string } {
  assertTree(input.files, 'resolution files');
  if (!Object.keys(input.files).length) throw new Error('resolution must contain at least one file');
  return withWriteTransaction(app, () => {
    const row = app.statement<{ id: string; session_id: string; state: string; rel_path: string }>(
      'SELECT id, session_id, state, rel_path FROM integration_conflicts WHERE id = ?').get(input.conflictId);
    if (!row || row.session_id !== input.sessionId) throw new Error(`conflict ${input.conflictId} not found`);
    if (row.state !== 'open') throw new Error(`conflict ${input.conflictId} is ${row.state}; only open conflicts can be resolved`);
    for (const path of Object.keys(input.files)) {
      if (!input.approvedScope.some((s) => path === s || path.startsWith(`${s}/`))) {
        throw new Error(`resolution path ${path} is outside the approved scope`);
      }
      if (path !== row.rel_path) throw new Error(`resolution path ${path} does not match conflict path ${row.rel_path}`);
    }
    const version = (app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM integration_resolutions WHERE conflict_id = ?').get(input.conflictId)?.n ?? 0) + 1;
    const id = randomUUID(); const digest = hash({ conflictId: input.conflictId, version, files: input.files });
    app.statement(`INSERT INTO integration_resolutions (id, conflict_id, session_id, version, files_json, digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, input.conflictId, input.sessionId, version, JSON.stringify(input.files), digest, now());
    app.statement("UPDATE integration_conflicts SET state = 'resolved' WHERE id = ?").run(input.conflictId);
    // Descendant recorded bases are stale: invalidate processed journal so
    // re-integration recomputes from the resolution, not cached revisions.
    app.statement('DELETE FROM integration_processed WHERE session_id = ?').run(input.sessionId);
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

export function freezeAggregate(app: AppDatabase, input: { sessionId: string; checkpointRevision: string; base: Tree }): AggregateRecord {
  assertTree(input.base, 'base');
  return withWriteTransaction(app, () => {
    const ckpt = app.statement<{ session_id: string; contributions_json: string; tree_json: string }>(
      'SELECT session_id, contributions_json, tree_json FROM integration_checkpoints WHERE revision = ?').get(input.checkpointRevision);
    if (!ckpt) throw new Error(`checkpoint ${input.checkpointRevision} not found`);
    if (ckpt.session_id !== input.sessionId) throw new Error(`checkpoint ${input.checkpointRevision} belongs to session ${ckpt.session_id}, not ${input.sessionId}`);
    const open = app.statement<{ n: number }>("SELECT COUNT(*) AS n FROM integration_conflicts WHERE session_id = ? AND state = 'open'").get(input.sessionId)?.n ?? 0;
    if (open) throw new Error(`session ${input.sessionId} has ${open} open conflict(s); freeze requires a complete checkpoint`);
    const candidateIds = parse<string[]>(ckpt.contributions_json, []);
    if (!candidateIds.length) throw new Error('cannot freeze an empty checkpoint');
    const tree = parse<Tree>(ckpt.tree_json, {});
    const preimages: Tree = {}; const postimages: Tree = {};
    for (const path of new Set([...Object.keys(input.base), ...Object.keys(tree)])) {
      const b = input.base[path] ?? null, p = tree[path] ?? null;
      if (b !== p) { preimages[path] = b; postimages[path] = p; }
    }
    const baseDigest = hash(identities(input.base));
    const candidateDigests = candidateIds.map((id) => {
      const row = app.statement<{ digest: string }>('SELECT digest FROM integration_candidates WHERE id = ?').get(id);
      if (!row) throw new Error(`candidate ${id} in checkpoint not found`);
      return { id, digest: row.digest };
    });
    const resolutionIds = app.statement<{ id: string }>(
      'SELECT r.id FROM integration_resolutions r JOIN integration_conflicts c ON c.id = r.conflict_id WHERE r.session_id = ? AND c.state = ? ORDER BY r.version').all(input.sessionId, 'resolved')
      .map((r) => r.id);
    // M0 proposal-contract shape: canonical sha256 over ordered
    // candidate/resolution identities, base digest, and ordered
    // preimage/postimage identities.
    const digest = hash({ sessionId: input.sessionId, checkpointRevision: input.checkpointRevision,
      baseDigest, candidateDigests, resolutionIds, preimages: identities(preimages), postimages: identities(postimages) });
    const id = randomUUID(); const revision = hash({ digest, candidateIds, resolutionIds });
    app.statement(`INSERT INTO integration_aggregates
      (id, session_id, checkpoint_revision, candidate_ids_json, resolution_ids_json, preimages_json, postimages_json,
       base_digest, digest, status, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'frozen', ?, ?, ?)`).run(
      id, input.sessionId, input.checkpointRevision, JSON.stringify(candidateIds), JSON.stringify(resolutionIds),
      JSON.stringify(preimages), JSON.stringify(postimages), baseDigest, digest, revision, now(), now());
    return getAggregate(app, id);
  });
}

export function recordVerification(app: AppDatabase, aggregateId: string, input: {
  digest: string; checks: CandidateCheck[];
}): void {
  const agg = getAggregate(app, aggregateId);
  if (input.digest !== agg.digest) throw new Error(`verification digest does not match aggregate digest for ${aggregateId}`);
  if (!input.checks.length) throw new Error('verification requires at least one check');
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

function intentLookup(app: AppDatabase, namespace: string, key: string, aggregateId: string): AggregateRecord | null {
  const row = app.statement<{ id: string }>('SELECT id FROM integration_aggregates WHERE idempotency_key = ?').get(`${namespace}:${key}`);
  if (!row) return null;
  if (row.id !== aggregateId) throw new Error(`idempotency key ${key} already used for a different aggregate`);
  return getAggregate(app, row.id);
}

export function acceptAggregate(app: AppDatabase, aggregateId: string, input: {
  expectedRevision: string; expectedDigest: string; idempotencyKey: string;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const prior = intentLookup(app, 'accept', input.idempotencyKey, aggregateId);
    if (prior) return prior;
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'frozen') throw new Error(`aggregate ${aggregateId} is ${agg.status}; only a frozen aggregate can be accepted`);
    if (input.expectedRevision !== agg.revision) throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    if (input.expectedDigest !== agg.digest) throw new Error(`expected digest mismatch for aggregate ${aggregateId}`);
    const checks = app.statement<{ status: string }>('SELECT status FROM integration_checks WHERE aggregate_id = ? AND digest = ?').all(aggregateId, agg.digest);
    if (!checks.length || checks.some((c) => c.status !== 'passed')) {
      throw new Error(`aggregate ${aggregateId} requires current passing combined verification bound to its digest`);
    }
    const latestReview = app.statement<{ outcome: string; findings_json: string }>(
      'SELECT outcome, findings_json FROM integration_reviews WHERE aggregate_id = ? AND digest = ? ORDER BY id DESC LIMIT 1').get(aggregateId, agg.digest);
    if (!latestReview || latestReview.outcome !== 'approved' || parse<string[]>(latestReview.findings_json, []).length) {
      throw new Error(`aggregate ${aggregateId} requires a latest approved review with no findings bound to its digest`);
    }
    app.statement("UPDATE integration_aggregates SET status = 'accepted', idempotency_key = ?, updated_at = ? WHERE id = ?").run(`accept:${input.idempotencyKey}`, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

export function rejectAggregate(app: AppDatabase, aggregateId: string, input: {
  expectedRevision: string; idempotencyKey: string;
}): AggregateRecord {
  return withWriteTransaction(app, () => {
    const prior = intentLookup(app, 'reject', input.idempotencyKey, aggregateId);
    if (prior) return prior;
    const agg = getAggregate(app, aggregateId);
    if (input.expectedRevision !== agg.revision) throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    if (agg.status !== 'frozen') throw new Error(`aggregate ${aggregateId} is ${agg.status}; only a frozen aggregate can be rejected`);
    app.statement("UPDATE integration_aggregates SET status = 'rejected', idempotency_key = ?, updated_at = ? WHERE id = ?").run(`reject:${input.idempotencyKey}`, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

export function applyAggregate(app: AppDatabase, aggregateId: string, input: {
  fs: IntegrationFs; idempotencyKey: string; expectedRevision?: string;
}): AggregateRecord {
  // Phase 1 (committed): durable journal intents before any fs write.
  const agg = withWriteTransaction(app, () => {
    const prior = intentLookup(app, 'apply', input.idempotencyKey, aggregateId);
    if (prior) return prior;
    const agg = getAggregate(app, aggregateId);
    if (agg.status !== 'accepted') throw new Error(`aggregate ${aggregateId} is ${agg.status}; only an accepted aggregate can be applied`);
    if (input.expectedRevision !== undefined && input.expectedRevision !== agg.revision) throw new Error(`expected revision mismatch for aggregate ${aggregateId}`);
    const unresolved = app.statement<{ rel_path: string; state: string; preimage_json: string }>("SELECT rel_path, state, preimage_json FROM integration_apply_journal WHERE aggregate_id = ? AND state IN ('pending','uncertain','blocked')").all(aggregateId);
    if (unresolved.length) {
      const reconcilable = unresolved.filter((r) => r.state === 'blocked' && input.fs.read(r.rel_path) === parse<string | null>(r.preimage_json, null));
      if (reconcilable.length !== unresolved.length) throw new Error(`aggregate ${aggregateId} has unresolved apply journal entries; reconcile before re-applying`);
      app.statement("DELETE FROM integration_apply_journal WHERE aggregate_id = ? AND state = 'blocked'").run(aggregateId);
    }
    for (const [path, post] of Object.entries(sortedTree(agg.postimages))) {
      assertSafePath(path);
      app.statement(`INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at)
        VALUES (?, ?, 'intent', ?, ?, 'pending', ?)`).run(aggregateId, path, JSON.stringify(agg.preimages[path] ?? null), JSON.stringify(post), now());
    }
    return agg;
  });
  if (agg.status === 'applied') return agg; // idempotent replay of a prior apply intent
  // Phase 2 (outside any transaction): guarded writes with verification.
  const written: string[] = []; const uncertain: string[] = [];
  try {
    for (const [path, post] of Object.entries(sortedTree(agg.postimages))) {
      const pre = agg.preimages[path] ?? null;
      if (input.fs.read(path) !== pre) {
        withWriteTransaction(app, () => app.statement("UPDATE integration_apply_journal SET state = 'blocked' WHERE aggregate_id = ? AND rel_path = ?").run(aggregateId, path));
        throw new Error(`preimage mismatch for ${path}: original changed since review; re-review required`);
      }
      if (post === null) input.fs.remove(path); else input.fs.write(path, post);
      if (input.fs.read(path) !== post) { uncertain.push(path); throw new Error(`postimage verification failed for ${path}`); }
      written.push(path);
    }
  } catch (error) {
    for (const path of [...written].reverse()) {
      if (input.fs.read(path) === (agg.postimages[path] ?? null)) {
        const pre = agg.preimages[path] ?? null;
        try { if (pre === null) input.fs.remove(path); else input.fs.write(path, pre); } catch { /* stays uncertain */ }
        if (input.fs.read(path) !== pre) uncertain.push(path);
      }
    }
    withWriteTransaction(app, () => {
      app.statement("UPDATE integration_apply_journal SET state = 'rolled_back' WHERE aggregate_id = ? AND rel_path IN (SELECT rel_path FROM integration_apply_journal WHERE aggregate_id = ? AND state = 'pending')").run(aggregateId, aggregateId);
      // Re-mark rows that could not be verified as uncertain (blocked).
      for (const p of uncertain) app.statement("UPDATE integration_apply_journal SET state = 'uncertain' WHERE aggregate_id = ? AND rel_path = ?").run(aggregateId, p);
    });
    throw error;
  }
  return withWriteTransaction(app, () => {
    app.statement("UPDATE integration_apply_journal SET state = 'applied' WHERE aggregate_id = ? AND state = 'pending'").run(aggregateId);
    app.statement("UPDATE integration_aggregates SET status = 'applied', idempotency_key = ?, updated_at = ? WHERE id = ?").run(`apply:${input.idempotencyKey}`, now(), aggregateId);
    return getAggregate(app, aggregateId);
  });
}

/** Report journal state; uncertain/blocked paths remain blocked until
 *  an operator reconciles them against the recorded pre/postimages. */
export function applyJournalState(app: AppDatabase, aggregateId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of app.statement<{ rel_path: string; state: string }>('SELECT rel_path, state FROM integration_apply_journal WHERE aggregate_id = ? ORDER BY id').all(aggregateId)) out[r.rel_path] = r.state;
  return out;
}
