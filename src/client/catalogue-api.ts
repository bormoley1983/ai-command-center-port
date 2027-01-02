import { readCsrfToken } from './auth.js';
export interface Template {
  id: number;
  name: string;
  role: string;
  model: string;
  guidance: string;
  settings: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface Assignment {
  id: number;
  templateId: number;
  projectId: number;
  guidanceOverride: string | null;
  enabled: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface EffectiveSettings {
  templateId: number;
  projectId: number;
  assigned: boolean;
  enabled: boolean;
  guidance: string;
  settings: Record<string, unknown>;
}
const BASE = '/api/v1/agent-catalogue';
async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Catalogue request failed (${res.status})`);
  }
  return (await res.json()) as T;
}
async function mutation<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': readCsrfToken() ?? '',
      'idempotency-key': crypto.randomUUID(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Catalogue request failed (${res.status})`);
  }
  return res.status === 204 ? ({} as T) : ((await res.json()) as T);
}
export const listTemplates = async (): Promise<Template[]> =>
  (await getJson<{ templates: Template[] }>(`${BASE}/templates`)).templates;
export const listAssignments = async (): Promise<Assignment[]> =>
  (await getJson<{ assignments: Assignment[] }>(`${BASE}/assignments`)).assignments;
export const createTemplate = async (body: {
  name: string;
  role: string;
  model?: string;
  guidance?: string;
  settings?: Record<string, unknown>;
}): Promise<Template> =>
  (await mutation<{ template: Template }>(`${BASE}/templates`, 'POST', body)).template;
export const updateTemplate = async (
  id: number,
  body: {
    name: string;
    role: string;
    model?: string;
    guidance?: string;
    settings?: Record<string, unknown>;
    expectedRevision: number;
  },
): Promise<Template> =>
  (await mutation<{ template: Template }>(`${BASE}/templates/${id}`, 'PUT', body)).template;
export const removeTemplate = async (
  id: number,
  expectedRevision: number,
  cascade = false,
): Promise<void> => {
  await mutation(`${BASE}/templates/${id}/remove`, 'POST', {
    expectedRevision,
    confirm: true,
    cascade,
  });
};
export const createAssignment = async (body: {
  templateId: number;
  projectId: number;
  guidanceOverride?: string;
}): Promise<Assignment> =>
  (await mutation<{ assignment: Assignment }>(`${BASE}/assignments`, 'POST', body)).assignment;
export const transferAssignment = async (
  id: number,
  toProjectId: number,
  expectedRevision: number,
): Promise<Assignment> =>
  (
    await mutation<{ assignment: Assignment }>(`${BASE}/assignments/${id}/transfer`, 'POST', {
      toProjectId,
      expectedRevision,
      confirm: true,
    })
  ).assignment;
export const removeAssignment = async (id: number, expectedRevision: number): Promise<void> => {
  await mutation(`${BASE}/assignments/${id}/remove`, 'POST', { expectedRevision, confirm: true });
};
export const fetchEffective = async (
  templateId: number,
  projectId: number,
): Promise<EffectiveSettings> =>
  (
    await getJson<{ effective: EffectiveSettings }>(
      `${BASE}/effective?templateId=${templateId}&projectId=${projectId}`,
    )
  ).effective;
