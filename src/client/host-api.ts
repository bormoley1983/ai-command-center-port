export interface UnavailableAction {
  id: string;
  label: string;
  reason: string;
}
export interface HostStatus {
  platform: string;
  architecture: string;
  version: string;
  loopbackOnly: boolean;
  lanEnabled: boolean;
  hostActionsAvailable: boolean;
  browserSessionSeparate: boolean;
  limitations: string[];
  unavailableActions: UnavailableAction[];
}
export interface ReleaseNote {
  version: string;
  date: string;
  notes: string[];
}
async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Host request failed (${res.status})`);
  }
  return (await res.json()) as T;
}
export const fetchHostStatus = async (): Promise<HostStatus> =>
  (await getJson<{ host: HostStatus }>('/api/v1/host/status')).host;
export const fetchReleases = async (): Promise<ReleaseNote[]> =>
  (await getJson<{ releases: ReleaseNote[] }>('/api/v1/host/releases')).releases;
