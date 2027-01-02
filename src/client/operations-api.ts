/** P09 Coordinator client API: read-only active/waiting/recovery view. */
export interface ActiveRunRowRecord {
  runId: number;
  cardId: number;
  projectId: number;
  goal: string;
  state: string;
  reservationId: number | null;
  reservationState: string | null;
  ownerCertainty: 'known-alive' | 'known-dead' | 'unknown';
  resources: string[];
  countedBudget: number;
  queuePosition: number | null;
  lastObservedAt: string;
  stale: boolean;
  blockingReason: string | null;
}
export interface WaitingRowRecord {
  ledgerId: number;
  accountId: number;
  schedulerId: string;
  runId: number | null;
  amount: number;
  queuePosition: number;
  lastObservedAt: string;
}
export interface RecoveryRowRecord {
  runId: number | null;
  projectId: number | null;
  reservationId: number | null;
  operationId: string | null;
  ownerCertainty: 'known-alive' | 'known-dead' | 'unknown';
  reason: string;
  budgetCounted: number;
  recoveryReachable: boolean;
}
export interface ActiveRunsViewRecord {
  active: ActiveRunRowRecord[];
  waiting: WaitingRowRecord[];
  recovery: RecoveryRowRecord[];
  generatedAt: string;
}

export async function getActiveRuns(projectId?: number): Promise<ActiveRunsViewRecord> {
  const query = projectId === undefined ? '' : `?projectId=${String(projectId)}`;
  const response = await fetch(`/api/v1/operations/active-runs${query}`, {
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error(`active-runs request failed (${String(response.status)})`);
  }
  return (await response.json()) as ActiveRunsViewRecord;
}

/** S14 Coordinator actions (server revalidates current worker identity). */
export interface StopOutcome {
  outcome: 'stopping';
  runId: number;
  reservationId: number;
  ownerPid: number | null;
}
export interface RecheckOutcome {
  outcome: 'terminated' | 'still-running' | 'no-active-worker';
  runId: number;
  reservationId: number | null;
  ownerPid: number | null;
}
export interface QueueItemOutcome {
  ledgerId: number;
  outcome: 'removed' | 'skipped';
  reason?: 'not-waiting' | 'not-found';
}
export interface QueueOutcome {
  items: QueueItemOutcome[];
  removedCount: number;
}

async function mutate<T>(url: string, body: unknown, idempotencyKey: string): Promise<T> {
  const csrf = document.cookie.match(/(?:^|;\s*)acc_csrf=([^;]*)/)?.[1];
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': decodeURIComponent(csrf ?? ''),
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`coordinator action failed (${String(response.status)})`);
  }
  return ((await response.json()) as { data: T }).data;
}
export const stopRunAction = (
  runId: number,
  expected: { expectedReservationId?: number; expectedOwnerPid?: number } = {},
  key = crypto.randomUUID(),
): Promise<StopOutcome> =>
  mutate<StopOutcome>(`/api/v1/operations/runs/${String(runId)}/stop`, expected, key);
export const recheckRunAction = (
  runId: number,
  expected: { expectedReservationId?: number; expectedOwnerPid?: number } = {},
  key = crypto.randomUUID(),
): Promise<RecheckOutcome> =>
  mutate<RecheckOutcome>(`/api/v1/operations/runs/${String(runId)}/recheck`, expected, key);
export const removeQueueItemsAction = (
  ledgerIds: number[],
  key = crypto.randomUUID(),
): Promise<QueueOutcome> =>
  mutate<QueueOutcome>('/api/v1/operations/queue/remove', { ledgerIds }, key);
export const clearQueueAction = (key = crypto.randomUUID()): Promise<QueueOutcome> =>
  mutate<QueueOutcome>('/api/v1/operations/queue/clear', {}, key);
