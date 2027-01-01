/**
 * Client-side board API (F2).
 *
 * Typed fetch wrappers around the /api/v1 board endpoints
 * (src/server/routes/board.ts), following the F1 auth.ts contract:
 *
 * - reads return parsed payloads and THROW BoardApiError on failure
 *   (components catch -> error strip, K8);
 * - mutations send the double-submit CSRF header and an idempotency key
 *   (K4: the CALLER owns the key so a retry re-sends the SAME key —
 *   duplicate key + identical intent replays the original result
 *   server-side);
 * - network-level failures become BoardApiError with retryable=true and
 *   the UNREACHABLE message, so busy states never stick (F1 review
 *   finding 4).
 *
 * Redaction-hazard note: the header object is built with bracket
 * assignment for 'idempotency-key' — the object-literal shape
 * 'idempotency-key': <value> gets mangled by this repo's write
 * tooling (F2.3 incident). Do not "simplify" it.
 */
import type { CardId, ProjectId } from '../shared/types.js';
import { readCsrfToken, UNREACHABLE_MESSAGE } from './auth.js';

/** Mirrors the server card lifecycle vocabulary (board/cards.ts). */
export type CardStatus = 'open' | 'in_progress' | 'done';
/** Mirrors the server attempt finish statuses (board/attempts.ts). */
export type AttemptFinishStatus = 'succeeded' | 'failed';

export interface ProjectRecord {
  id: ProjectId;
  alias: string;
  rootPath: string;
  gitDetected: boolean;
  registeredAt: string;
  revision: number;
}

export interface AttemptRecord {
  id: number;
  cardId: CardId;
  status: string;
  startedAt: string;
  finishedAt?: string;
  resultSummary?: string;
}

export interface CardRecord {
  id: CardId;
  projectId: ProjectId;
  area: string;
  title: string;
  details: string;
  status: CardStatus;
  revision: number;
  inQueue: boolean;
  queueOrder: number | null;
  draftGoal: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

/** A card as listed by GET /cards: the card plus its latest attempt. */
export interface CardWithLatest extends CardRecord {
  latestAttempt: AttemptRecord | null;
}

export interface ExclusionRule {
  component: string;
  reason: string;
}

export interface CapabilityResult {
  id: string;
  category: string;
  status: string;
  detail: string;
  facts?: Record<string, unknown>;
  probedIn?: string;
}

export interface ProjectDetail {
  project: ProjectRecord;
  exclusions: {
    static: readonly ExclusionRule[];
    privateData: ExclusionRule;
  };
  capabilities: readonly CapabilityResult[];
}

export interface EventRecord {
  seq: number;
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  actor: string;
  causationId?: string;
  payload: Record<string, unknown>;
}

export interface EventPage {
  events: EventRecord[];
  nextCursor: number;
}

export interface CardUpdateChanges {
  title?: string;
  details?: string;
  status?: CardStatus;
}

/**
 * A typed API failure: the F0 error envelope (code, message,
 * correlationId, retryable) plus the HTTP status. Network failures carry
 * status 0 and retryable=true.
 */
export class BoardApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly correlationId: string | undefined;
  readonly retryable: boolean;
  readonly detail?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    correlationId: string | undefined,
    retryable: boolean,
    detail?: unknown,
  ) {
    super(message);
    this.name = 'BoardApiError';
    this.status = status;
    this.code = code;
    this.correlationId = correlationId;
    this.retryable = retryable;
    this.detail = detail;
  }
}

interface ErrorEnvelope {
  code?: string;
  message?: string;
  correlationId?: string;
  retryable?: boolean;
}

/**
 * The app shell registers a handler here (App.tsx): when ANY board
 * request gets a 401 (expired or revoked session), the shell re-probes
 * the session and falls back to the login view — instead of the board
 * showing an ordinary error under a "Reconnecting" indicator forever
 * (F2 review finding 7). Set to null on shell teardown.
 */
let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function readError(response: Response): Promise<BoardApiError> {
  let body: ErrorEnvelope = {};
  try {
    body = (await response.json()) as ErrorEnvelope;
  } catch {
    // Non-JSON error body: keep the status-derived code.
  }
  return new BoardApiError(
    response.status,
    body.code ?? `http_${String(response.status)}`,
    body.message ?? `API returned ${response.status}`,
    body.correlationId,
    body.retryable ?? false,
    body as unknown,
  );
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init });
  } catch {
    // Network-level failure (server down / connection dropped): an
    // ordinary retryable error so busy states never stick.
    throw new BoardApiError(0, 'unreachable', UNREACHABLE_MESSAGE, undefined, true);
  }
  if (response.status === 401) {
    // Expired/revoked session: let the shell re-probe and fall back to
    // the login view (F2 review finding 7). The typed 401 still throws
    // below so in-flight callers settle normally.
    unauthorizedHandler?.();
  }
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as T;
}

/**
 * Mutation request: CSRF header + caller-owned idempotency key. The key
 * is assigned with bracket syntax on purpose (redaction hazard above).
 */
async function mutate<T>(
  url: string,
  method: 'POST' | 'PATCH' | 'PUT',
  key: string,
  body: unknown,
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-csrf-token': readCsrfToken() ?? '',
  };
  headers['idempotency-key'] = key;
  return request<T>(url, { method, headers, body: JSON.stringify(body) });
}

// --- Reads ----------------------------------------------------------------

export function listProjects(): Promise<{ projects: ProjectRecord[] }> {
  return request('/api/v1/projects', { method: 'GET' });
}

export function getProject(projectId: ProjectId): Promise<ProjectDetail> {
  return request(`/api/v1/projects/${String(projectId)}`, { method: 'GET' });
}

export function listCards(projectId?: ProjectId): Promise<{ cards: CardWithLatest[] }> {
  const query = projectId === undefined ? '' : `?projectId=${String(projectId)}`;
  return request(`/api/v1/cards${query}`, { method: 'GET' });
}

export function getCard(cardId: CardId): Promise<{ card: CardRecord; attempts: AttemptRecord[] }> {
  return request(`/api/v1/cards/${String(cardId)}`, { method: 'GET' });
}

export function readEvents(afterSeq: number, limit?: number): Promise<EventPage> {
  const params = new URLSearchParams({ after: String(afterSeq) });
  if (limit !== undefined) {
    params.set('limit', String(limit));
  }
  return request(`/api/v1/events?${params.toString()}`, { method: 'GET' });
}

// --- Mutations (caller owns the idempotency key) ----------------------------

export function registerProject(
  key: string,
  input: { path: string; alias: string },
): Promise<{ project: ProjectRecord; duplicate: boolean }> {
  return mutate('/api/v1/projects', 'POST', key, input);
}

export function createCard(
  key: string,
  projectId: ProjectId,
  input: { title: string; details?: string },
): Promise<{ card: CardRecord; duplicate: boolean }> {
  return mutate(`/api/v1/projects/${String(projectId)}/cards`, 'POST', key, input);
}

export function updateCard(
  key: string,
  cardId: CardId,
  changes: CardUpdateChanges,
  expectedRevision: number,
): Promise<{ card: CardRecord; duplicate: boolean }> {
  return mutate(`/api/v1/cards/${String(cardId)}`, 'PATCH', key, {
    ...changes,
    expectedRevision,
  });
}

export function startAttempt(
  key: string,
  cardId: CardId,
): Promise<{ attempt: AttemptRecord; duplicate: boolean }> {
  return mutate(`/api/v1/cards/${String(cardId)}/attempts`, 'POST', key, {});
}

export function finishAttempt(
  key: string,
  attemptId: number,
  input: { status: AttemptFinishStatus; resultSummary?: string },
): Promise<{ attempt: AttemptRecord; duplicate: boolean }> {
  return mutate(`/api/v1/attempts/${String(attemptId)}/finish`, 'POST', key, input);
}

// --- Retention (F5-5 slice 6) ----------------------------------------------
// Typed wrappers for the F5-5 retention surface (settings, preview, the
// confirmed deletion, and the cleanup-intent status). Mutations keep the
// caller-owned idempotency key (K4: a retry re-sends the SAME key).

export interface RetentionSettingsRecord {
  projectId: ProjectId;
  retentionMode: string;
  revision: number;
}

export interface RetentionExclusionRecord {
  category: string;
  count: number;
  reason: string;
}

export interface RetentionPreviewRecord {
  projectId: ProjectId;
  generatedAt: string;
  token: string;
  eligibleRuns: number[];
  protectedRuns: number[];
  inProgressRuns: number[];
  affected: Record<string, number>;
  excluded: RetentionExclusionRecord[];
}

export interface RetentionDeletionRecord {
  projectId: ProjectId;
  token: string;
  deleted: Record<string, number>;
  deletedRuns: number[];
  protectedRuns: number[];
  cleanupIntentId: number;
}

export interface CleanupIntentRecord {
  id: number;
  projectId: ProjectId;
  token: string;
  status: 'pending' | 'completed' | 'failed';
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecoveryPathRecord {
  relPath: string;
  recordedState: string;
  classification: 'confirmed-preimage' | 'confirmed-postimage' | 'uncertain';
  evidence: string;
}

export interface RecoveryOperationRecord {
  operationId: string;
  kind: string;
  runId: number;
  projectId: number;
  status: string;
  reconciliationStatus: string | null;
  classification: string;
  disposition: 'paused' | 'resumable' | 'applied-verify';
  processOwnership: 'absent' | 'live-owned' | 'live-unowned-reused-pid' | 'unknown';
  safeNextSteps: string[];
  blocksConflictingWork: boolean;
  hasUnresolvedEvidence: boolean;
  paths: RecoveryPathRecord[];
}

export interface RecoveryViewRecord {
  operations: RecoveryOperationRecord[];
  heldReservations: number;
  pendingApprovals: number;
  generatedAt: string;
}

/** F6-5 read-only recovery view (session-guarded server route). */
export function getRecoveryView(projectId: ProjectId): Promise<RecoveryViewRecord> {
  return request(`/api/v1/recovery?projectId=${String(projectId)}`, { method: 'GET' });
}

export function getRetentionSettings(
  projectId: ProjectId,
): Promise<{ retention: RetentionSettingsRecord }> {
  return request(`/api/v1/projects/${String(projectId)}/retention`, { method: 'GET' });
}

export function updateRetentionSettings(
  key: string,
  projectId: ProjectId,
  input: { mode: string },
): Promise<{ retention: RetentionSettingsRecord; duplicate: boolean }> {
  return mutate(`/api/v1/projects/${String(projectId)}/retention`, 'PUT', key, input);
}

export function previewRetention(
  projectId: ProjectId,
): Promise<{ preview: RetentionPreviewRecord }> {
  return request(`/api/v1/projects/${String(projectId)}/retention/preview`, { method: 'GET' });
}

export function deleteRetentionHistory(
  key: string,
  projectId: ProjectId,
  token: string,
): Promise<{ deletion: RetentionDeletionRecord; duplicate: boolean }> {
  return mutate(`/api/v1/projects/${String(projectId)}/retention/delete`, 'POST', key, { token });
}

export function listCleanupIntents(
  projectId?: ProjectId,
): Promise<{ intents: CleanupIntentRecord[] }> {
  const query = projectId === undefined ? '' : `?projectId=${String(projectId)}`;
  return request(`/api/v1/retention/cleanup-intents${query}`, { method: 'GET' });
}

export interface RetentionSurfacesPreviewRecord {
  projectId: number;
  held: string[];
  affected: Record<string, number>;
  excluded: { category: string; count: number; reason: string }[];
}

export function previewRetentionSurfaces(
  projectId: ProjectId,
): Promise<{ preview: RetentionSurfacesPreviewRecord }> {
  return request(`/api/v1/projects/${String(projectId)}/retention/surfaces/preview`, {
    method: 'GET',
  });
}

export interface ArchiveSearchHitRecord {
  cardId: number;
  projectId: number;
  title: string;
  details: string;
  area: string;
  status: string;
  revision: number;
  archivedAt: string;
  archiveRevision: number;
  attemptCount: number;
  lastActor: string | null;
  matchedIn: 'title' | 'details' | 'conversation';
  snippet: string;
  turnSeq: number | null;
}
export function searchArchive(
  query: string,
  projectId?: ProjectId,
  cursor?: string,
): Promise<{
  search: { hits: ArchiveSearchHitRecord[]; nextCursor: string | null; total: number };
}> {
  const params = new URLSearchParams({ q: query });
  if (projectId !== undefined) {
    params.set('projectId', String(projectId));
  }
  if (cursor !== undefined) {
    params.set('cursor', cursor);
  }
  return request(`/api/v1/archive/search?${params.toString()}`, { method: 'GET' });
}
export interface ArchiveSettingsRecord {
  projectId: number;
  autoArchiveEnabled: boolean;
  autoAfterDays: number | null;
  revision: number;
}
export function getArchiveSettings(
  projectId: ProjectId,
): Promise<{ settings: ArchiveSettingsRecord }> {
  return request(`/api/v1/projects/${String(projectId)}/archive-settings`, { method: 'GET' });
}
export function updateArchiveSettings(
  key: string,
  projectId: ProjectId,
  input: { autoArchiveEnabled?: boolean; autoAfterDays?: number | null; expectedRevision: number },
): Promise<{ settings: ArchiveSettingsRecord; duplicate: boolean }> {
  return mutate(`/api/v1/projects/${String(projectId)}/archive-settings`, 'PUT', key, input);
}
export function previewArchive(
  projectId: ProjectId,
  days?: number,
): Promise<{
  preview: {
    projectId: number;
    days: number;
    items: { cardId: number; title: string; updatedAt: string; reason: string }[];
  };
}> {
  const params = days === undefined ? '' : `?days=${String(days)}`;
  return request(`/api/v1/projects/${String(projectId)}/archive-preview${params}`, {
    method: 'GET',
  });
}
export function runAutoArchive(
  key: string,
  projectId: ProjectId,
): Promise<{
  autoArchive: { projectId: number; archived: number; skipped: number; eligible: number };
  duplicate: boolean;
}> {
  return mutate(`/api/v1/projects/${String(projectId)}/archive-auto-run`, 'POST', key, {});
}
export function archiveCard(
  key: string,
  cardId: CardId,
  expectedRevision: number,
): Promise<{ archived: unknown; duplicate: boolean }> {
  return mutate(`/api/v1/cards/${String(cardId)}/archive`, 'POST', key, { expectedRevision });
}
export function restoreCard(
  key: string,
  cardId: CardId,
  input: { expectedRevision: number; archiveRevision: number; proposedArea?: string },
): Promise<{ restored: unknown; duplicate: boolean }> {
  return mutate(`/api/v1/cards/${String(cardId)}/restore`, 'POST', key, input);
}
