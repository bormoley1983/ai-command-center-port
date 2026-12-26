/**
 * Client launch API (P02): mode switch, settings summary, task launches.
 * Same contract as board-api: CSRF double-submit + caller-owned
 * idempotency keys (retry re-sends the same key).
 */
import { readCsrfToken } from './auth.js';
import { BoardApiError } from './board-api.js';

export type LaunchMode = 'manual' | 'yolo';

export interface LaunchModeRecord {
  projectId: number;
  mode: LaunchMode;
  revision: number;
}

export interface LaunchSettingRow {
  field: string;
  inherited: string;
  requested: string;
  effective: string;
  reason: string;
}

export interface LaunchSettingsSummary {
  rows: LaunchSettingRow[];
  workerModel: string | null;
  reviewerModel: string | null;
  coordinatorModel?: string | null;
  localOnly: boolean;
  localOnlyProminent: boolean;
  providerConfigured: boolean;
  gitDetected: boolean;
  settingsRevision?: number | null;
  assignment?: { coordinator: string | null; worker: string | null; reviewer: string | null };
  limits: { maxReviewCycles: number; retryWindowSeconds: number };
}

export interface TaskLaunchReceipt {
  receiptId: string;
  projectId: number;
  cardId: number;
  runId: number;
  mode: LaunchMode;
  modeRevision: number;
  placementOnly: boolean;
  planningIntentId: number | null;
  reason?: string;
  settingsSummary: LaunchSettingsSummary;
  frozenRequest: Record<string, unknown>;
  createdAt: string;
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new BoardApiError(
      0,
      'UNREACHABLE',
      'Server unreachable. Check that the local service is running.',
      undefined,
      true,
    );
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    throw new BoardApiError(
      response.status,
      error?.code ?? 'http-error',
      error?.message ?? `Request failed (${response.status})`,
      undefined,
      response.status >= 500,
    );
  }
  return payload;
}

function mutationHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-CSRF-Token': readCsrfToken() ?? '',
  };
  headers['idempotency-key'] = key;
  return headers;
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export async function getLaunchMode(projectId: number): Promise<LaunchModeRecord> {
  const payload = (await requestJson(`/api/v1/projects/${projectId}/launch-mode`, {
    credentials: 'same-origin',
  })) as { data: LaunchModeRecord };
  return payload.data;
}

export async function setLaunchMode(
  key: string,
  projectId: number,
  input: { mode: LaunchMode; expectedRevision: number },
): Promise<LaunchModeRecord> {
  const payload = (await requestJson(`/api/v1/projects/${projectId}/launch-mode`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: mutationHeaders(key),
    body: JSON.stringify(input),
  })) as { data: LaunchModeRecord };
  return payload.data;
}

export async function getLaunchSettingsSummary(projectId: number): Promise<LaunchSettingsSummary> {
  const payload = (await requestJson(`/api/v1/projects/${projectId}/launch-settings-summary`, {
    credentials: 'same-origin',
  })) as { data: LaunchSettingsSummary };
  return payload.data;
}

export interface LaunchDispatchResult {
  planningIntentId: number;
  runId: number;
  dispatched: boolean;
  held?: boolean;
  outcome?: 'plan-submitted' | 'provider-failed' | 'already-claimed' | 'uncertain';
}

export async function createTaskLaunch(
  key: string,
  projectId: number,
  input: {
    title?: string;
    details?: string;
    cardId?: number;
    expectedCardRevision?: number;
    goal: string;
    inQueue: boolean;
    startPlanning: boolean;
    expectedModeRevision: number;
    requestedRoute?: 'any' | 'local-only';
    expectedSettingsRevision?: number | null;
  },
): Promise<{ receipt: TaskLaunchReceipt; dispatch?: LaunchDispatchResult }> {
  const payload = (await requestJson(`/api/v1/projects/${projectId}/task-launches`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(key),
    body: JSON.stringify(input),
  })) as { data: TaskLaunchReceipt; dispatch?: LaunchDispatchResult };
  return { receipt: payload.data, dispatch: payload.dispatch };
}

/** Authenticated recovery lookup for a launch whose response was dropped. */
export interface RecoveredLaunch {
  receipt: TaskLaunchReceipt;
  planningIntentState: string | null;
  /** Claimed after the send boundary: outcome uncertain, never resend. */
  uncertain: boolean;
}

/** Dedicated continuation bound to a recorded launch's idempotency key. */
export async function continueTaskLaunch(
  projectId: number,
  key: string,
): Promise<{
  receipt: TaskLaunchReceipt;
  dispatch: unknown;
  superseded?: boolean;
  supersededReason?: string;
  freshSettingsSummary?: LaunchSettingsSummary;
  planningIntentState?: string;
}> {
  const payload = (await requestJson(`/api/v1/projects/${projectId}/task-launches/continue`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(key),
    body: JSON.stringify({ key }),
  })) as {
    data: TaskLaunchReceipt;
    dispatch: unknown;
    superseded?: boolean;
    supersededReason?: string;
    freshSettingsSummary?: LaunchSettingsSummary;
    planningIntentState?: string;
  };
  return {
    receipt: payload.data,
    dispatch: payload.dispatch,
    superseded: payload.superseded,
    supersededReason: payload.supersededReason,
    freshSettingsSummary: payload.freshSettingsSummary,
    planningIntentState: payload.planningIntentState,
  };
}

/** Authenticated recovery lookup for a launch whose response was dropped. */
export async function recoverTaskLaunch(
  projectId: number,
  key: string,
): Promise<RecoveredLaunch | null> {
  try {
    // The key never travels in a URL: guarded body-based lookup.
    const payload = (await requestJson(`/api/v1/projects/${projectId}/task-launches/recovery`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: mutationHeaders(key),
      body: JSON.stringify({ key }),
    })) as {
      data: TaskLaunchReceipt;
      planningIntentState: string | null;
      planningIntentUncertain?: boolean;
    };
    return {
      receipt: payload.data,
      planningIntentState: payload.planningIntentState ?? null,
      uncertain: payload.planningIntentUncertain === true,
    };
  } catch (err) {
    // Only a confirmed absence retires the pending action; offline or
    // server errors keep it so a retry cannot create a second launch.
    if (err instanceof BoardApiError && err.status === 404) {
      return null;
    }
    throw err;
  }
}
