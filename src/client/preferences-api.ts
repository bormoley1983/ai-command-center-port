import { CSRF_COOKIE_NAME } from './auth.js';
const CSRF_HEADER_NAME = 'x-csrf-token';
export interface SavedReply {
  id: number;
  name: string;
  buttonLabel: string | null;
  text: string;
  createdAt: string;
  updatedAt: string;
}
export interface Profile {
  displayName: string;
  portrait: string | null;
  language: string;
  colorChoice: string;
  reducedMotion: boolean;
  portraitVersion: number;
  updatedAt: string | null;
}
export interface Appearance {
  projectId: number;
  theme: string;
  updatedAt: string | null;
}
async function csrfToken(): Promise<string> {
  const res = await fetch('/api/v1/session', { cache: 'no-store' });
  const data = (await res.json()) as { csrfToken?: string };
  return data.csrfToken ?? '';
}
export async function fetchCsrf(): Promise<string> {
  return csrfToken();
}
async function mutation(
  url: string,
  method: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', [CSRF_HEADER_NAME]: await csrfToken() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Preferences request failed (${res.status})`);
  }
  return res.status === 204 ? {} : ((await res.json()) as Record<string, unknown>);
}
async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Preferences request failed (${res.status})`);
  }
  return (await res.json()) as T;
}
export const listSavedReplies = async (): Promise<SavedReply[]> =>
  (await getJson<{ savedReplies: SavedReply[] }>('/api/v1/preferences/saved-replies')).savedReplies;
export const createSavedReply = async (body: {
  name: string;
  text: string;
  buttonLabel?: string | null;
}): Promise<SavedReply> =>
  (
    (await mutation('/api/v1/preferences/saved-replies', 'POST', body)) as {
      savedReply: SavedReply;
    }
  ).savedReply;
export const updateSavedReply = async (
  id: number,
  body: { name: string; text: string; buttonLabel?: string | null },
): Promise<SavedReply> =>
  (
    (await mutation(`/api/v1/preferences/saved-replies/${id}`, 'PUT', body)) as {
      savedReply: SavedReply;
    }
  ).savedReply;
export const deleteSavedReply = async (id: number): Promise<void> => {
  await mutation(`/api/v1/preferences/saved-replies/${id}`, 'DELETE');
};
export const previewSavedReply = async (
  id: number,
  draft: string,
  cursor: number,
  destination: unknown,
): Promise<{ text: string; cursor: number; authorizes: boolean; destination: unknown }> =>
  (
    (await mutation(`/api/v1/preferences/saved-replies/${id}/preview`, 'POST', {
      draft,
      cursor,
      destination,
    })) as { preview: { text: string; cursor: number; authorizes: boolean; destination: unknown } }
  ).preview;
export const fetchProfile = async (): Promise<{ profile: Profile; release: { version: string } }> =>
  getJson<{ profile: Profile; release: { version: string } }>('/api/v1/preferences/profile');
export const updateProfile = async (body: Record<string, unknown>): Promise<Profile> =>
  ((await mutation('/api/v1/preferences/profile', 'PUT', body)) as { profile: Profile }).profile;
export const restoreProfile = async (): Promise<Profile> =>
  ((await mutation('/api/v1/preferences/profile/restore-default', 'POST')) as { profile: Profile })
    .profile;
export const fetchAppearance = async (projectId: number): Promise<Appearance> =>
  (
    await getJson<{ appearance: Appearance }>(
      `/api/v1/preferences/projects/${projectId}/appearance`,
    )
  ).appearance;
export const updateAppearance = async (projectId: number, theme: string): Promise<Appearance> =>
  (
    (await mutation(`/api/v1/preferences/projects/${projectId}/appearance`, 'PUT', { theme })) as {
      appearance: Appearance;
    }
  ).appearance;
export const restoreAppearance = async (projectId: number): Promise<Appearance> =>
  (
    (await mutation(
      `/api/v1/preferences/projects/${projectId}/appearance/restore-default`,
      'POST',
    )) as { appearance: Appearance }
  ).appearance;
export { CSRF_COOKIE_NAME };
