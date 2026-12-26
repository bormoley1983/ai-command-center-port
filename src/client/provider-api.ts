/**
 * P01 provider client: thin wrappers over the existing provider routes
 * (src/server/routes/provider.ts). No secrets: settings carry only a
 * hasApiKey presence boolean; the credential stays in the host env.
 */
import { BoardApiError } from './board-api.js';
import { readCsrfToken, UNREACHABLE_MESSAGE } from './auth.js';

export type ProviderRole = 'coordinator' | 'worker' | 'reviewer';
export type RouteClassification = 'local' | 'cloud' | 'unknown';

export interface ModelRouteInput {
  alias: string;
  classification: RouteClassification;
  operatorConfirmedLocal: boolean;
}
export interface ProviderSettingsInput {
  endpoint: string;
  defaultModel: string;
  models: ModelRouteInput[];
  roleOverrides: Partial<Record<ProviderRole, string>>;
  reviewerAlternatives: string[];
  retryConfig?: { retryDelaysSeconds: number[]; fallbackDelaySeconds: number };
  expectedRevision: number;
}
export interface ProviderSettings extends Omit<ProviderSettingsInput, 'expectedRevision'> {
  revision: number;
  updatedAt: string;
  /** Preserved verbatim on save (server clears it when absent in PUT). */
  retryConfig?: { retryDelaysSeconds: number[]; fallbackDelaySeconds: number };
}
export interface ProviderSettingsResponse {
  settings: ProviderSettings | null;
  hasApiKey: boolean;
}
export interface ProbeCheck {
  id: string;
  status: 'supported' | 'unsupported' | 'unproven';
  detail: string;
}
export interface ProbeRoleGate {
  role: ProviderRole;
  alias: string;
  classification: RouteClassification;
  aliasAvailable: boolean;
  localOnlyAllowed: boolean;
  permitted: boolean;
  denialReason?: string;
}
export interface ProbeReport {
  endpoint: string;
  probedAt: string;
  checks: ProbeCheck[];
  roles: ProbeRoleGate[];
  allRolesPermitted: boolean;
  extraAliasGates: unknown[];
}
export interface ProviderStatusView {
  state: string;
  uiState: string;
  probed: boolean;
  available?: boolean;
  label?: string;
}
export interface ProviderAvailability {
  providers: Partial<Record<'codex' | 'claude', ProviderStatusView>>;
  litellm: {
    available: boolean;
    destination?: string;
    transportLocation?: string;
    classification?: RouteClassification;
  };
}

interface ErrorEnvelope {
  code?: string;
  message?: string;
  correlationId?: string;
  retryable?: boolean;
}

async function readError(response: Response): Promise<BoardApiError> {
  let body: ErrorEnvelope = {};
  try {
    body = (await response.json()) as ErrorEnvelope;
  } catch {
    /* keep status code */
  }
  return new BoardApiError(
    response.status,
    body.code ?? `http_${String(response.status)}`,
    body.message ?? `API returned ${response.status}`,
    body.correlationId,
    body.retryable ?? false,
  );
}
async function request<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init });
  } catch {
    throw new BoardApiError(0, 'unreachable', UNREACHABLE_MESSAGE, undefined, true);
  }
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as T;
}

export function getProviderSettings(): Promise<ProviderSettingsResponse> {
  return request('/api/v1/provider/settings', { method: 'GET' });
}
export function saveProviderSettings(
  key: string,
  input: ProviderSettingsInput,
): Promise<{ settings: ProviderSettings; duplicate: boolean }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-csrf-token': readCsrfToken() ?? '',
  };
  headers['idempotency-key'] = key;
  return request('/api/v1/provider/settings', {
    method: 'PUT',
    headers,
    body: JSON.stringify(input),
  });
}
/** Stateless probe: CSRF-gated, deliberately NO idempotency key (server contract). */
export function probeProvider(): Promise<ProbeReport> {
  return request('/api/v1/provider/probe', {
    method: 'POST',
    headers: { 'x-csrf-token': readCsrfToken() ?? '' },
    body: '{}',
  });
}
export function getProviderAvailability(): Promise<ProviderAvailability> {
  return request('/api/v1/provider/availability', { method: 'GET' });
}
