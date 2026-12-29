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
