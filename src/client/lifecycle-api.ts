import { readCsrfToken } from './auth.js';
import { BoardApiError } from './board-api.js';

export interface ActiveWork {
  activeRuns: number;
  activeLeases: number;
  openReleases: number;
  pendingCommandDecisions: number;
  openQuestions: number;
  activeSessions: number;
  drafts: number;
}

export interface DrainRequest {
  id: number;
  requestedBy: string;
  reason: string;
  status: 'draining' | 'uncertain' | 'reconciled' | 'confirmed' | 'released';
  proofDeadline: string;
  activeWork: ActiveWork;
  recoveryInstructions: string;
  createdAt: string;
  resolvedAt: string | null;
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  const payload = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok) {
    throw new BoardApiError(
      response.status,
      payload?.error?.code ?? 'http-error',
      payload?.error?.message ?? `Request failed (${response.status})`,
      undefined,
      false,
    );
  }
  return payload;
}

/** Read the CSRF token fresh for every mutation: the initial session
 *  probe sets the cookie only after first login, so a module-load
 *  capture would send a stale/empty token on first-login mutations. */
function mutationHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-CSRF-Token': readCsrfToken() ?? '',
  };
}

export async function fetchActiveWork(): Promise<{
  activeWork: ActiveWork;
  draining: boolean;
  lastSafeScreen: string | null;
  latestDrain: DrainRequest | null;
}> {
  return (await requestJson('/api/v1/host/active-work', { credentials: 'same-origin' })) as never;
}

export async function requestDrain(reason: string): Promise<DrainRequest> {
  const payload = (await requestJson('/api/v1/host/drain', {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({ confirm: true, reason }),
  })) as { drain: DrainRequest };
  return payload.drain;
}

export async function getDrain(id: number): Promise<DrainRequest> {
  const payload = (await requestJson(`/api/v1/host/drain/${String(id)}`, {
    credentials: 'same-origin',
  })) as { drain: DrainRequest };
  return payload.drain;
}

export async function reconcileDrain(id: number): Promise<DrainRequest> {
  const payload = (await requestJson(`/api/v1/host/drain/${String(id)}/reconcile`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({}),
  })) as { drain: DrainRequest };
  return payload.drain;
}

export async function confirmShutdown(id: number): Promise<DrainRequest> {
  const payload = (await requestJson(`/api/v1/host/drain/${String(id)}/confirm-shutdown`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({}),
  })) as { drain: DrainRequest };
  return payload.drain;
}

export async function releaseDrainGate(id: number): Promise<DrainRequest> {
  const payload = (await requestJson(`/api/v1/host/drain/${String(id)}/release-gate`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({}),
  })) as { drain: DrainRequest };
  return payload.drain;
}

export async function detachViewer(): Promise<void> {
  // keepalive so the detach survives tab teardown; viewer-only, no shutdown.
  await fetch('/api/v1/host/viewer-detach', {
    method: 'POST',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({}),
    keepalive: true,
  }).catch(() => undefined);
}

export async function saveLastSafeScreen(screen: string): Promise<void> {
  await requestJson('/api/v1/host/last-safe-screen', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: mutationHeaders(),
    body: JSON.stringify({ screen }),
  }).catch(() => undefined);
}
