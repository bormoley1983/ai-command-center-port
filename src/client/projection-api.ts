import { readCsrfToken } from './auth.js';
export interface DeskItem {
  cardId: number;
  revision: number;
  projectId: number;
  area: string;
  title: string;
  lane: string;
  status: string;
  assignee: string | null;
  runId: number | null;
  stateVersion: number | null;
  reason: string | null;
  actionRef: string | null;
  resultRef: string | null;
  allowedActions: string[];
  blockedReason: string | null;
  cycleCap?: boolean;
  unreadCount?: number;
  queueOrder: number | null;
  updatedAt: string;
  pendingCount?: number;
  badges?: { reason: string; actionRef: string }[];
}
export interface DeskResult {
  asOfSeq: number;
  projectId: number;
  scope: 'desk';
  viewedRev?: number;
  counts: { cards: number; pending: number; unread: number; active?: number };
  items: DeskItem[];
  next: string | null;
}
export interface AttentionItem {
  requestId: string;
  revision: number;
  priority: number;
  reason: string;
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
  cycleCap?: boolean;
  lane: string;
}
export interface AttentionResult {
  asOfSeq: number;
  scope: 'attention';
  viewedRev?: number;
  counts: { pending: number; unread: number; cards: number; active?: number };
  items: AttentionItem[];
  next: string | null;
}
async function readJson<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    throw new Error(`API returned ${res.status}`);
  }
  return (await res.json()) as T;
}
async function get<T>(url: string): Promise<T> {
  return readJson<T>(await fetch(url, { cache: 'no-store', credentials: 'same-origin' }));
}
export function fetchDesk(
  projectId: number,
  opts: {
    area?: string;
    assignee?: string;
    state?: string;
    pageToken?: string;
    limit?: number;
  } = {},
): Promise<DeskResult> {
  const q = new URLSearchParams({ projectId: String(projectId) });
  if (opts.area) {
    q.set('area', opts.area);
  }
  if (opts.assignee) {
    q.set('assignee', opts.assignee);
  }
  if (opts.state) {
    q.set('state', opts.state);
  }
  if (opts.pageToken) {
    q.set('pageToken', opts.pageToken);
  }
  if (opts.limit) {
    q.set('limit', String(opts.limit));
  }
  return get<DeskResult>(`/api/v1/desk?${q.toString()}`);
}
export function fetchAttention(
  opts: { projectId?: number; reason?: string; pageToken?: string; limit?: number } = {},
): Promise<AttentionResult> {
  const q = new URLSearchParams();
  if (opts.projectId) {
    q.set('projectId', String(opts.projectId));
  }
  if (opts.reason) {
    q.set('reason', opts.reason);
  }
  if (opts.pageToken) {
    q.set('pageToken', opts.pageToken);
  }
  if (opts.limit) {
    q.set('limit', String(opts.limit));
  }
  return get<AttentionResult>(`/api/v1/attention${q.size ? `?${q.toString()}` : ''}`);
}
export async function searchAttention(
  q: string,
  opts: { projectId?: number; reason?: string; pageToken?: string; limit?: number } = {},
): Promise<AttentionResult> {
  return readJson<AttentionResult>(
    await fetch('/api/v1/attention/search', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q, ...opts }),
    }),
  );
}
export function retainSelected<T extends { cardId: number }>(
  items: T[],
  selectedCardId: number | null,
): number | null {
  return selectedCardId !== null && items.some((i) => i.cardId === selectedCardId)
    ? selectedCardId
    : null;
}

export async function markViewed(resultRef: string): Promise<{ ok: boolean }> {
  return readJson<{ ok: boolean }>(
    await fetch('/api/v1/attention/viewed', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-csrf-token': readCsrfToken() ?? '' },
      body: JSON.stringify({ resultRef }),
    }),
  );
}
