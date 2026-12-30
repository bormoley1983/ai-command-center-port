import { readCsrfToken } from './auth.js';
export type ConversationKind = 'user' | 'agent' | 'tool' | 'system';
export interface ConversationEntry {
  id: number;
  cardId: number;
  projectId: number;
  seq: number;
  kind: ConversationKind;
  body: string;
  createdAt: string;
}
export interface HistoryPage {
  entries: ConversationEntry[];
  hasMore: boolean;
  nextBeforeSeq: number | null;
}
export interface DraftRecord {
  user: string;
  projectId: number;
  cardId: number;
  purpose: string;
  body: string;
  revision: number;
  updatedAt: string;
}
export class ConversationApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ConversationApiError';
    this.status = status;
  }
}
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    throw new ConversationApiError(0, 'Server unreachable.');
  }
  if (!response.ok) {
    let message = response.statusText;
    try {
      message = ((await response.json()) as { message?: string }).message ?? message;
    } catch {
      /* keep statusText */
    }
    throw new ConversationApiError(response.status, message);
  }
  return (await response.json()) as T;
}
export function fetchHistory(
  projectId: number,
  cardId: number,
  limit = 50,
  beforeSeq?: number,
): Promise<HistoryPage> {
  const q = new URLSearchParams({ projectId: String(projectId), limit: String(limit) });
  if (beforeSeq !== undefined) {
    q.set('beforeSeq', String(beforeSeq));
  }
  return request<HistoryPage>(`/api/v1/cards/${String(cardId)}/history?${q.toString()}`);
}
export function appendHistory(
  projectId: number,
  cardId: number,
  kind: ConversationKind,
  body: string,
  clientIntent: string,
): Promise<{ entry: ConversationEntry; duplicate: boolean }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-csrf-token': readCsrfToken() ?? '',
  };
  headers['idempotency-key'] = clientIntent;
  return request(`/api/v1/cards/${String(cardId)}/history`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ projectId, kind, body }),
  });
}
export function fetchDraft(
  projectId: number,
  cardId: number,
  purpose: string,
): Promise<{ draft: DraftRecord | null }> {
  return request(
    `/api/v1/cards/${String(cardId)}/drafts/${encodeURIComponent(purpose)}?projectId=${String(projectId)}`,
  );
}
export function saveDraft(
  projectId: number,
  cardId: number,
  purpose: string,
  body: string,
  expectedRevision: number,
): Promise<{ draft: DraftRecord }> {
  return request(`/api/v1/cards/${String(cardId)}/drafts/${encodeURIComponent(purpose)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-csrf-token': readCsrfToken() ?? '' },
    body: JSON.stringify({ projectId, body, expectedRevision }),
  });
}
export function discardDraft(
  projectId: number,
  cardId: number,
  purpose: string,
): Promise<{ discarded: boolean }> {
  return request(
    `/api/v1/cards/${String(cardId)}/drafts/${encodeURIComponent(purpose)}?projectId=${String(projectId)}`,
    {
      method: 'DELETE',
      headers: { 'x-csrf-token': readCsrfToken() ?? '' },
    },
  );
}
export type QueuedStatus =
  'queued' | 'claimed' | 'delivered' | 'withdrawn' | 'failed' | 'uncertain';
export interface QueuedMessage {
  id: number;
  user: string;
  projectId: number;
  cardId: number;
  seq: number;
  body: string;
  deliveryKind: 'queued';
  status: QueuedStatus;
  clientIntent: string;
  draftPurpose: string | null;
  draftRevision: number | null;
  historyEntryId: number | null;
  createdAt: string;
  claimedAt: string | null;
  deliveredAt: string | null;
}
const csrfHeaders = (): Record<string, string> => ({
  'content-type': 'application/json',
  'x-csrf-token': readCsrfToken() ?? '',
});
export function fetchQueuedMessages(
  projectId: number,
  cardId: number,
): Promise<{ messages: QueuedMessage[] }> {
  return request(`/api/v1/cards/${String(cardId)}/messages?projectId=${String(projectId)}`);
}
export function enqueueMessage(
  projectId: number,
  cardId: number,
  body: string,
  clientIntent: string,
  purpose?: string,
  expectedDraftRevision?: number,
  attachmentIds?: number[],
): Promise<{ message: QueuedMessage; attachments?: unknown[]; requiresConfirmation?: boolean }> {
  const headers = csrfHeaders();
  headers['idempotency-key'] = clientIntent;
  return request(`/api/v1/cards/${String(cardId)}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId,
      body,
      deliveryKind: 'queued',
      ...(purpose !== undefined ? { purpose, expectedDraftRevision } : {}),
      ...(attachmentIds !== undefined && attachmentIds.length > 0 ? { attachmentIds } : {}),
    }),
  });
}
export function withdrawQueuedMessage(
  projectId: number,
  cardId: number,
  messageId: number,
): Promise<{ message: QueuedMessage }> {
  return request(
    `/api/v1/cards/${String(cardId)}/messages/${String(messageId)}/withdraw?projectId=${String(projectId)}`,
    { method: 'POST', headers: { 'x-csrf-token': readCsrfToken() ?? '' } },
  );
}
