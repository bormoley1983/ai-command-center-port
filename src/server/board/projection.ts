/**
 * P07 board read-model projections (D2a desk / D2b attention).
 * Rebuildable from canonical tables only; never mutates execution state.
 * Cursor tokens bind account scope, filter digest, order and asOfSeq;
 * a mismatched/expired token rebuilds from page one (contracts.md).
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { projectNotFoundError } from './errors.js';

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export type DeskLane = 'inbox' | 'queued' | 'active' | 'waiting' | 'review' | 'done';
export type AttentionReason = 'recovery' | 'approval' | 'answer' | 'review';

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
}
export interface DeskResult {
  asOfSeq: number;
  projectId: number;
  scope: 'desk';
  counts: { cards: number; pending: number; unread: number };
  items: DeskItem[];
  next: string | null;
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
}
export interface AttentionResult {
  asOfSeq: number;
  scope: 'attention';
  counts: { pending: number; unread: number; cards: number };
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
  updated_at: string;
}
interface RunRow {
  id: number;
  card_id: number;
  project_id: number;
  state: string;
  state_version: number;
  updated_at: string;
}
interface QuestionRow {
  id: number;
  run_id: number;
  question: string;
  asked_at: string;
  state: string;
}

function asOfSeq(app: AppDatabase): number {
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
  lastId: string;
}
function encodeToken(t: Token): string {
  return Buffer.from(JSON.stringify(t), 'utf8').toString('base64url');
}
function decodeToken(raw: string | undefined, scope: string, expectedDigest: string): Token | null {
  if (raw === undefined) {
    return null;
  }
  try {
    const t = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Token;
    if (t.scope !== scope || t.digest !== expectedDigest || typeof t.lastId !== 'string') {
      return null;
    }
    return t;
  } catch {
    return null;
  }
}

function latestRun(app: AppDatabase, cardId: number): RunRow | undefined {
  return app
    .statement<RunRow>(
      'SELECT id, card_id, project_id, state, state_version, updated_at FROM runs WHERE card_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(cardId);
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
function reasonForRun(run: RunRow | undefined): AttentionReason | null {
  if (!run) {
    return null;
  }
  if (['recovery_required', 'conflicted', 'paused'].includes(run.state)) {
    return 'recovery';
  }
  if (run.state === 'awaiting_answer') {
    return 'answer';
  }
  if (run.state === 'awaiting_plan_approval' || run.state === 'awaiting_command_approval') {
    return 'approval';
  }
  if (run.state === 'awaiting_acceptance') {
    return 'review';
  }
  return null;
}
function openQuestion(app: AppDatabase, runId: number): QuestionRow | undefined {
  return app
    .statement<QuestionRow>(
      "SELECT id, run_id, question, asked_at, state FROM run_questions WHERE run_id = ? AND state = 'open' ORDER BY id ASC LIMIT 1",
    )
    .get(runId);
}
function attentionForCard(
  app: AppDatabase,
  card: CardRow,
): { reason: AttentionReason | null; actionRef: string | null; run: RunRow | undefined } {
  const run = latestRun(app, card.id);
  const reason = reasonForRun(run);
  if (reason === 'answer' && run) {
    const q = openQuestion(app, run.id);
    if (q) {
      return { reason, actionRef: `question-${q.id}`, run };
    }
  }
  if (reason && run) {
    return { reason, actionRef: `${reason}-${run.id}`, run };
  }
  return { reason: null, actionRef: null, run };
}

export function getDesk(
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
  const cards = app
    .statement<CardRow>(
      'SELECT * FROM cards WHERE project_id = ? ORDER BY CASE WHEN in_queue = 1 THEN 0 ELSE 1 END ASC, queue_order ASC, id ASC',
    )
    .all(input.projectId)
    .filter((c) => input.area === undefined || c.area === input.area)
    .filter(
      (c) =>
        input.state === undefined ||
        c.status === input.state ||
        laneFor(c, latestRun(app, c.id)) === input.state,
    )
    .filter(
      (c) =>
        input.assignee === undefined ||
        assigneeFor(app, latestRun(app, c.id)?.id) === input.assignee,
    );
  const seq = asOfSeq(app);
  const counts = { cards: cards.length, pending: 0, unread: 0 };
  const allItems: DeskItem[] = cards.map((c) => {
    const { reason, actionRef, run } = attentionForCard(app, c);
    const lane = laneFor(c, run);
    if (reason) {
      counts.pending += 1;
    }
    if (lane === 'review') {
      counts.unread += 1;
    }
    return {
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
      reason,
      actionRef,
      resultRef: lane === 'review' && run ? `run-${run.id}` : null,
      allowedActions: reason === 'answer' ? ['open', 'answer'] : ['open'],
      blockedReason: reason ? (run?.state ?? null) : null,
      queueOrder: c.queue_order,
      updatedAt: c.updated_at,
    };
  });
  const token = decodeToken(input.pageToken, 'desk', d);
  const idx = token ? allItems.findIndex((i) => String(i.cardId) === token.lastId) : -1;
  const from = idx >= 0 ? idx + 1 : 0; // expired/unknown token rebuilds from first page
  const page = allItems.slice(from, from + limit);
  const next =
    from + limit < allItems.length && page.length > 0
      ? encodeToken({
          scope: 'desk',
          digest: d,
          asOfSeq: seq,
          lastId: String(page[page.length - 1]!.cardId),
        })
      : null;
  return { asOfSeq: seq, projectId: input.projectId, scope: 'desk', counts, items: page, next };
}

const PRIORITY: Record<AttentionReason, number> = {
  recovery: 0,
  approval: 1,
  answer: 2,
  review: 3,
};
function collectAttention(
  app: AppDatabase,
  projectId?: number,
  reason?: AttentionReason,
  text?: string,
): AttentionItem[] {
  const cards =
    projectId === undefined
      ? app.statement<CardRow>('SELECT * FROM cards ORDER BY id ASC').all()
      : app
          .statement<CardRow>('SELECT * FROM cards WHERE project_id = ? ORDER BY id ASC')
          .all(projectId);
  const items: AttentionItem[] = [];
  for (const c of cards) {
    const run = latestRun(app, c.id);
    if (!run) {
      continue;
    }
    const r = reasonForRun(run);
    if (!r || (reason && r !== reason)) {
      continue;
    }
    const q = r === 'answer' ? openQuestion(app, run.id) : undefined;
    if (r === 'answer' && !q) {
      continue;
    }
    const summary = q?.question ?? `${r} pending for run ${run.id}`;
    if (
      text &&
      !summary.toLowerCase().includes(text.toLowerCase()) &&
      !c.title.toLowerCase().includes(text.toLowerCase())
    ) {
      continue;
    }
    // enqueue event: latest event for this run, else run updated_at with seq 0
    const ev = app
      .statement<{ seq: number; occurred_at: string }>(
        'SELECT seq, occurred_at FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1',
      )
      .get(run.id);
    items.push({
      requestId: q ? `question-${q.id}` : `${r}-${run.id}`,
      revision: run.state_version,
      priority: PRIORITY[r],
      reason: r,
      projectId: c.project_id,
      cardId: c.id,
      runId: run.id,
      actionRef: q ? `question-${q.id}` : `${r}-${run.id}`,
      resultRef: r === 'review' ? `run-${run.id}` : null,
      enqueuedAt: q?.asked_at ?? ev?.occurred_at ?? run.updated_at,
      enqueueSeq: ev?.seq ?? 0,
      summary,
      allowedActions: r === 'answer' ? ['open', 'answer'] : ['open'],
      blockedReason: run.state,
      lane: laneFor(c, run),
    });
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
export function getAttention(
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
  const all = collectAttention(app, input.projectId, input.reason, input.text);
  const seq = asOfSeq(app);
  const token = decodeToken(input.pageToken, 'attention', d);
  const idx = token ? all.findIndex((i) => i.requestId === token.lastId) : -1;
  const from = idx >= 0 ? idx + 1 : 0; // expired/unknown token rebuilds from first page
  const page = all.slice(from, from + limit);
  const next =
    from + limit < all.length && page.length > 0
      ? encodeToken({
          scope: 'attention',
          digest: d,
          asOfSeq: seq,
          lastId: page[page.length - 1]!.requestId,
        })
      : null;
  return {
    asOfSeq: seq,
    scope: 'attention',
    counts: {
      pending: all.length,
      unread: all.filter((i) => i.reason === 'review').length,
      cards: new Set(all.map((i) => i.cardId)).size,
    },
    items: page,
    next,
  };
}
export { decodeToken as _decodeTokenForTests };
