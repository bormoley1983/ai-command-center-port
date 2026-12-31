/**
 * P07 board read-model projections (D2a desk / D2b attention).
 * Rebuildable from canonical tables only; never mutates execution state.
 * Derived from ALL outstanding records (every run of a card, every open
 * question) grouped by actual business identity, not latest-run-only.
 * Cursor tokens bind account scope, filter digest, order and asOfSeq;
 * a token whose asOfSeq no longer matches the current watermark rebuilds
 * from page one (so insertions/reordering cannot hide rows). Computation
 * is synchronous over one better-sqlite3 connection, i.e. one snapshot.
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { projectNotFoundError, invalidIdError } from './errors.js';
import { ARCHIVE_VISIBILITY_FILTER, hasArchiveTable } from './archive-guard.js';
import { withReadTransaction } from '../db/transaction.js';

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export type DeskLane = 'inbox' | 'queued' | 'active' | 'waiting' | 'review' | 'done';
export type AttentionReason = 'recovery' | 'approval' | 'answer' | 'review';

export interface Badge {
  reason: AttentionReason;
  actionRef: string;
}
export interface DeskItem {
  cardId: number;
  revision: number;
  projectId: number;
  area: string;
  title: string;
  lane: DeskLane;
  status: string;
  assignee: string | null;
  runId: number | null;
  stateVersion: number | null;
  reason: AttentionReason | null;
  actionRef: string | null;
  resultRef: string | null;
  allowedActions: string[];
  blockedReason: string | null;
  queueOrder: number | null;
  updatedAt: string;
  pendingCount: number;
  badges: Badge[];
  cycleCap?: boolean;
  unreadCount?: number;
}
export interface DeskResult {
  asOfSeq: number;
  projectId: number;
  scope: 'desk';
  viewedRev: number;
  counts: { cards: number; pending: number; unread: number; active: number };
  items: DeskItem[];
  next: string | null;
}
function isCycleCapPause(app: AppDatabase, runId: number, stateVersion: number): boolean {
  const row = app
    .statement<{ payload: string }>(
      "SELECT payload FROM events WHERE run_id = ? AND type = 'review.cycle.cap_reached' ORDER BY seq DESC LIMIT 1",
    )
    .get(runId);
  if (!row) {
    return false;
  }
  try {
    const marker = JSON.parse(row.payload) as { pausedAtVersion?: number };
    return marker.pausedAtVersion === stateVersion;
  } catch {
    return false;
  }
}
export interface AttentionItem {
  requestId: string;
  revision: number;
  priority: number;
  reason: AttentionReason;
  projectId: number;
  cardId: number;
  runId: number;
  actionRef: string;
  resultRef: string | null;
  enqueuedAt: string;
  enqueueSeq: number;
  summary: string;
  allowedActions: string[];
  blockedReason: string | null;
  lane: DeskLane;
  cycleCap?: boolean;
}
export interface AttentionResult {
  asOfSeq: number;
  scope: 'attention';
  viewedRev: number;
  counts: { pending: number; unread: number; cards: number; active: number };
  items: AttentionItem[];
  next: string | null;
}

interface CardRow {
  id: number;
  project_id: number;
  area: string;
  title: string;
  status: string;
  revision: number;
  in_queue: number;
  queue_order: number | null;
  resume_reason: string | null;
  updated_at: string;
}
interface RunRow {
  id: number;
  card_id: number;
  project_id: number;
  state: string;
  state_version: number;
  resume_reason: string | null;
  updated_at: string;
}
interface QuestionRow {
  id: number;
  run_id: number;
  question: string;
  asked_at: string;
  state: string;
}

export function asOfSeq(app: AppDatabase): number {
  return app.statement<{ m: number | null }>('SELECT MAX(seq) AS m FROM events').get()?.m ?? 0;
}
export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_PAGE_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('limit must be a positive integer');
  }
  return Math.min(limit, MAX_PAGE_LIMIT);
}
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}
interface Token {
  scope: string;
  digest: string;
  asOfSeq: number;
  /** Receipt revision the token was minted at; receipt-only changes restart the page. */
  viewedRev: number;
  lastId: string;
}
function encodeToken(t: Token): string {
  return Buffer.from(JSON.stringify(t), 'utf8').toString('base64url');
}
function decodeToken(
  raw: string | undefined,
  scope: string,
  expectedDigest: string,
  currentSeq: number,
  currentViewedRev: number,
): Token | null {
  if (raw === undefined) {
    return null;
  }
  try {
    const t = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Token;
    // Stale watermark, wrong scope/digest, or malformed token: rebuild from page one.
    if (
      t.scope !== scope ||
      t.digest !== expectedDigest ||
      typeof t.lastId !== 'string' ||
      t.asOfSeq !== currentSeq ||
      t.viewedRev !== currentViewedRev
    ) {
      return null;
    }
    return t;
  } catch {
    return null;
  }
}
function runsForCard(app: AppDatabase, cardId: number): RunRow[] {
  return app
    .statement<RunRow>(
      'SELECT id, card_id, project_id, state, state_version, resume_reason, updated_at FROM runs WHERE card_id = ? ORDER BY id ASC',
    )
    .all(cardId);
}
function latestRun(app: AppDatabase, cardId: number): RunRow | undefined {
  const r = runsForCard(app, cardId);
  return r[r.length - 1];
}
function assigneeFor(app: AppDatabase, runId: number | undefined): string | null {
  if (runId === undefined) {
    return null;
  }
  const row = app
    .statement<{ role_assignments_json: string }>(
      'SELECT role_assignments_json FROM plan_revisions WHERE run_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(runId);
  if (!row) {
    return null;
  }
  try {
    const r = JSON.parse(row.role_assignments_json) as Record<string, string>;
    return r.worker ?? r.coordinator ?? null;
  } catch {
    return null;
  }
}
function laneFor(card: CardRow, run: RunRow | undefined): DeskLane {
  if (card.status === 'done') {
    return 'done';
  }
  if (run) {
    if (
      [
        'awaiting_plan_approval',
        'awaiting_command_approval',
        'awaiting_answer',
        'paused',
        'recovery_required',
        'conflicted',
      ].includes(run.state)
    ) {
      return 'waiting';
    }
    if (run.state === 'awaiting_acceptance') {
      return 'review';
    }
    if (['planning', 'executing', 'reviewing', 'applying'].includes(run.state)) {
      return 'active';
    }
  }
  if (card.in_queue === 1) {
    return 'queued';
  }
  return 'inbox';
}
export function reasonForState(state: string): AttentionReason | null {
  if (['recovery_required', 'conflicted', 'paused'].includes(state)) {
    return 'recovery';
  }
  if (state === 'awaiting_answer') {
    return 'answer';
  }
  if (state === 'awaiting_plan_approval' || state === 'awaiting_command_approval') {
    return 'approval';
  }
  if (state === 'awaiting_acceptance') {
    return 'review';
  }
  return null;
}
function openQuestions(app: AppDatabase, runId: number): QuestionRow[] {
  return app
    .statement<QuestionRow>(
      "SELECT id, run_id, question, asked_at, state FROM run_questions WHERE run_id = ? AND state = 'open' ORDER BY id ASC",
    )
    .all(runId);
}
function enqueueForQuestion(
  app: AppDatabase,
  runId: number,
  questionId: number,
): { seq: number; occurred_at: string } | undefined {
  const rows = app
    .statement<{ seq: number; occurred_at: string; payload: string }>(
      "SELECT seq, occurred_at, payload FROM events WHERE run_id = ? AND type = 'question.asked' ORDER BY seq ASC",
    )
    .all(runId);
  for (const r of rows) {
    try {
      if ((JSON.parse(r.payload) as { questionId?: number }).questionId === questionId) {
        return r;
      }
    } catch {
      /* skip */
    }
  }
  return undefined;
}
function enqueueForState(
  app: AppDatabase,
  runId: number,
  state: string,
  stateVersion: number,
): { seq: number; occurred_at: string } | undefined {
  const rows = app
    .statement<{ seq: number; occurred_at: string; payload: string }>(
      "SELECT seq, occurred_at, payload FROM events WHERE run_id = ? AND type = 'run.transitioned' ORDER BY seq ASC",
    )
    .all(runId);
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.payload) as { to?: string; stateVersion?: number };
      if (parsed.to === state && parsed.stateVersion === stateVersion) {
        return r;
      }
    } catch {
      /* skip */
    }
  }
  return app
    .statement<{ seq: number; occurred_at: string }>(
      'SELECT seq, occurred_at FROM events WHERE run_id = ? ORDER BY seq ASC LIMIT 1',
    )
    .get(runId);
}
export function viewedRevision(app: AppDatabase, actor: string): number {
  const row = app
    .statement<{ value: string }>('SELECT value FROM app_meta WHERE key = ?')
    .get(`attention_viewed_rev:${actor}`);
  return row ? Number(row.value) || 0 : 0;
}
function viewedRefs(app: AppDatabase, actor: string): Set<string> {
  try {
    const row = app
      .statement<{ value: string }>('SELECT value FROM app_meta WHERE key = ?')
      .get(`attention_viewed:${actor}`);
    const parsed = row ? (JSON.parse(row.value) as Record<string, string>) : {};
    return new Set(Object.keys(parsed));
  } catch {
    return new Set();
  }
}
export function markViewed(app: AppDatabase, actor: string, resultRef: string): void {
  const m = /^run-(\d+)-(\d+)$/.exec(resultRef);
  const run = m
    ? app
        .statement<{ state: string; state_version: number }>(
          'SELECT state, state_version FROM runs WHERE id = ?',
        )
        .get(Number(m[1]))
    : undefined;
  if (
    !resultRef ||
    resultRef.length > 128 ||
    !m ||
    run?.state !== 'awaiting_acceptance' ||
    run?.state_version !== Number(m[2])
  ) {
    throw invalidIdError('resultRef');
  }
  const seen = viewedRefs(app, actor);
  seen.add(resultRef);
  const value = JSON.stringify(
    Object.fromEntries([...seen].map((k) => [k, new Date().toISOString()])),
  );
  app
    .statement(
      'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(`attention_viewed:${actor}`, value);
  app
    .statement(
      "INSERT INTO app_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
    )
    .run(`attention_viewed_rev:${actor}`);
}
/** All outstanding attention items for one card, across all its runs. */
function outstandingForCard(app: AppDatabase, card: CardRow): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const run of runsForCard(app, card.id)) {
    const reason = reasonForState(run.state);
    const qbase = {
      priority: PRIORITY.answer,
      reason: 'answer' as const,
      projectId: card.project_id,
      cardId: card.id,
      runId: run.id,
      revision: run.state_version,
      blockedReason: run.state,
      lane: laneFor(card, run),
    };
    for (const q of openQuestions(app, run.id)) {
      const qev = enqueueForQuestion(app, run.id, q.id);
      items.push({
        ...qbase,
        requestId: `question-${q.id}`,
        actionRef: `question-${q.id}`,
        resultRef: null,
        enqueuedAt: q.asked_at,
        enqueueSeq: qev?.seq ?? 0,
        summary: q.question,
        // Answering is lifecycle-gated to awaiting_answer; other states
        // surface the question read-only so its identity stays visible.
        allowedActions: run.state === 'awaiting_answer' ? ['open', 'answer'] : ['open'],
      });
    }
    if (!reason || reason === 'answer') {
      continue; // no state request; awaiting_answer with no open question is not one
    }
    const base = { ...qbase, priority: PRIORITY[reason], reason };
    const ev = enqueueForState(app, run.id, run.state, run.state_version);
    const actionRef = `${reason}-${run.state}-${run.id}-${run.state_version}`;
    items.push({
      ...base,
      requestId: actionRef,
      actionRef,
      resultRef: reason === 'review' ? `run-${run.id}-${run.state_version}` : null,
      enqueuedAt: ev?.occurred_at ?? run.updated_at,
      enqueueSeq: ev?.seq ?? 0,
      summary: `${reason} pending for run ${run.id} (${run.state}${run.resume_reason ? ` — ${run.resume_reason}` : ''})`,
      cycleCap: run.state === 'paused' && isCycleCapPause(app, run.id, run.state_version),
      allowedActions: ['open'],
    });
  }
  return items;
}
const PRIORITY: Record<AttentionReason, number> = {
  recovery: 0,
  approval: 1,
  answer: 2,
  review: 3,
};

function getDeskImpl(
  app: AppDatabase,
  input: {
    actor: string;
    projectId: number;
    area?: string;
    assignee?: string;
    state?: string;
    pageToken?: string;
    limit?: number;
  },
): DeskResult {
  const project = app
    .statement<{ id: number }>('SELECT id FROM projects WHERE id = ?')
    .get(input.projectId);
  if (!project) {
    throw projectNotFoundError(input.projectId);
  }
  const limit = clampLimit(input.limit);
  const d = digest({
    actor: input.actor,
    scope: 'desk',
    projectId: input.projectId,
    area: input.area ?? null,
    assignee: input.assignee ?? null,
    state: input.state ?? null,
    order: 'queueOrder,id',
  });
  const seq = asOfSeq(app);
  const viewed = viewedRefs(app, input.actor);
  const cards = app
    .statement<CardRow>(
      `SELECT * FROM cards WHERE project_id = ?${hasArchiveTable(app) ? ' AND ' + ARCHIVE_VISIBILITY_FILTER : ''} ORDER BY CASE WHEN in_queue = 1 THEN 0 ELSE 1 END ASC, queue_order ASC, id ASC`,
    )
    .all(input.projectId)
    .filter((c) => input.area === undefined || c.area === input.area)
    .filter(
      (c) =>
        input.assignee === undefined ||
        assigneeFor(app, latestRun(app, c.id)?.id) === input.assignee,
    );
  const allItems: DeskItem[] = [];
  for (const c of cards) {
    const outstanding = outstandingForCard(app, c).sort(
      (a, b) =>
        a.priority - b.priority ||
        a.enqueueSeq - b.enqueueSeq ||
        a.requestId.localeCompare(b.requestId),
    );
    const primary = outstanding[0];
    const run = primary
      ? runsForCard(app, c.id).find((r) => r.id === primary.runId)
      : latestRun(app, c.id);
    const lane = primary ? primary.lane : laneFor(c, run);
    const stateOk =
      input.state === undefined ||
      c.status === input.state ||
      lane === input.state ||
      outstanding.some((o) => o.reason === input.state);
    if (!stateOk) {
      continue;
    }
    const unreadCount = outstanding.filter(
      (o) => o.resultRef !== null && !viewed.has(o.resultRef),
    ).length;
    allItems.push({
      cardId: c.id,
      revision: c.revision,
      projectId: c.project_id,
      area: c.area,
      title: c.title,
      lane,
      status: c.status,
      assignee: assigneeFor(app, run?.id),
      runId: run?.id ?? null,
      stateVersion: run?.state_version ?? null,
      reason: primary?.reason ?? null,
      actionRef: primary?.actionRef ?? null,
      resultRef: primary?.resultRef ?? null,
      allowedActions: primary ? [...primary.allowedActions] : ['open'],
      blockedReason: primary?.blockedReason ?? null,
      queueOrder: c.queue_order,
      updatedAt: c.updated_at,
      pendingCount: outstanding.length,
      cycleCap: outstanding.some((o) => o.cycleCap === true),
      badges: outstanding.map((o) => ({ reason: o.reason, actionRef: o.actionRef })),
      unreadCount,
    } as DeskItem);
  }
  const counts = {
    cards: allItems.length,
    pending: allItems.reduce((n, i) => n + i.pendingCount, 0),
    unread: allItems.reduce((n, i) => n + (i.unreadCount ?? 0), 0),
    active: allItems.reduce((n, i) => n + i.badges.filter((b) => b.reason !== 'review').length, 0),
  };
  const clean = allItems;
  const deskViewedRev = viewedRevision(app, input.actor);
  const token = decodeToken(input.pageToken, 'desk', d, seq, deskViewedRev);
  const idx = token ? clean.findIndex((i) => String(i.cardId) === token.lastId) : -1;
  const from = idx >= 0 ? idx + 1 : 0;
  const page = clean.slice(from, from + limit);
  const next =
    from + limit < clean.length && page.length > 0
      ? encodeToken({
          scope: 'desk',
          digest: d,
          asOfSeq: seq,
          viewedRev: deskViewedRev,
          lastId: String(page[page.length - 1]!.cardId),
        })
      : null;
  return {
    asOfSeq: seq,
    projectId: input.projectId,
    scope: 'desk',
    viewedRev: deskViewedRev,
    counts,
    items: page,
    next,
  };
}

function collectAttention(
  app: AppDatabase,
  projectId: number | undefined,
  reason: AttentionReason | undefined,
  text: string | undefined,
): AttentionItem[] {
  const cards =
    projectId === undefined
      ? app.statement<CardRow>('SELECT * FROM cards ORDER BY id ASC').all()
      : app
          .statement<CardRow>('SELECT * FROM cards WHERE project_id = ? ORDER BY id ASC')
          .all(projectId);
  const items: AttentionItem[] = [];
  for (const c of cards) {
    for (const item of outstandingForCard(app, c)) {
      if (reason && item.reason !== reason) {
        continue;
      }
      if (
        text &&
        !item.summary.toLowerCase().includes(text.toLowerCase()) &&
        !c.title.toLowerCase().includes(text.toLowerCase())
      ) {
        continue;
      }
      items.push(item);
    }
  }
  items.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.enqueueSeq - b.enqueueSeq ||
      a.enqueuedAt.localeCompare(b.enqueuedAt) ||
      a.requestId.localeCompare(b.requestId),
  );
  return items;
}
function getAttentionImpl(
  app: AppDatabase,
  input: {
    actor: string;
    projectId?: number;
    reason?: AttentionReason;
    pageToken?: string;
    limit?: number;
    text?: string;
  },
): AttentionResult {
  if (
    input.projectId !== undefined &&
    !app.statement<{ id: number }>('SELECT id FROM projects WHERE id = ?').get(input.projectId)
  ) {
    throw projectNotFoundError(input.projectId);
  }
  const limit = clampLimit(input.limit);
  const d = digest({
    actor: input.actor,
    scope: 'attention',
    projectId: input.projectId ?? null,
    reason: input.reason ?? null,
    text: input.text ?? null,
    order: 'priority,enqueueSeq,requestId',
  });
  const seq = asOfSeq(app);
  const viewed = viewedRefs(app, input.actor);
  const all = collectAttention(app, input.projectId, input.reason, input.text);
  const attentionViewedRev = viewedRevision(app, input.actor);
  const token = decodeToken(input.pageToken, 'attention', d, seq, attentionViewedRev);
  const idx = token ? all.findIndex((i) => i.requestId === token.lastId) : -1;
  const from = idx >= 0 ? idx + 1 : 0;
  const page = all.slice(from, from + limit);
  const next =
    from + limit < all.length && page.length > 0
      ? encodeToken({
          scope: 'attention',
          digest: d,
          asOfSeq: seq,
          viewedRev: attentionViewedRev,
          lastId: page[page.length - 1]!.requestId,
        })
      : null;
  return {
    asOfSeq: seq,
    scope: 'attention',
    viewedRev: attentionViewedRev,
    counts: {
      pending: all.length,
      unread: all.filter((i) => i.resultRef !== null && !viewed.has(i.resultRef)).length,
      active: all.filter((i) => i.reason !== 'review').length,
      cards: new Set(all.map((i) => i.cardId)).size,
    },
    items: page,
    next,
  };
}
export { decodeToken as _decodeTokenForTests };

export function getDesk(app: AppDatabase, input: Parameters<typeof getDeskImpl>[1]): DeskResult {
  return withReadTransaction(app, () => getDeskImpl(app, input));
}
export function getAttention(
  app: AppDatabase,
  input: Parameters<typeof getAttentionImpl>[1],
): AttentionResult {
  return withReadTransaction(app, () => getAttentionImpl(app, input));
}
