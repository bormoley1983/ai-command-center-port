// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createSavedReply,
  deleteSavedReply,
  fetchAppearance,
  fetchProfile,
  listSavedReplies,
  previewSavedReply,
  restoreAppearance,
  restoreProfile,
  updateAppearance,
  updateProfile,
  updateSavedReply,
  fetchCsrf,
} from '../../src/client/preferences-api.js';
import { contrastError } from '../../src/server/preferences/errors.js';
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());
describe('preferences-api helpers', () => {
  it('covers every helper against a stubbed fetch', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/api/v1/session') {
        return json({ csrfToken: 'tok' });
      }
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/preview')) {
        return json({ preview: { text: 'x', cursor: 1, authorizes: false, destination: null } });
      }
      return json({
        savedReply: { id: 1 },
        profile: { displayName: 'A' },
        appearance: { projectId: 1, theme: 'dark' },
        savedReplies: [],
        release: { version: '1' },
      });
    });
    expect(await fetchCsrf()).toBe('tok');
    expect(await listSavedReplies()).toEqual([]);
    expect((await createSavedReply({ name: 'a', text: 'b' })).id).toBe(1);
    expect((await updateSavedReply(1, { name: 'a', text: 'b' })).id).toBe(1);
    await deleteSavedReply(1);
    expect((await previewSavedReply(1, 'd', 0, null)).authorizes).toBe(false);
    expect((await fetchProfile()).release.version).toBe('1');
    expect((await updateProfile({ displayName: 'A' })).displayName).toBe('A');
    expect((await restoreProfile()).displayName).toBe('A');
    expect((await fetchAppearance(1)).theme).toBe('dark');
    expect((await updateAppearance(1, 'dark')).theme).toBe('dark');
    expect((await restoreAppearance(1)).theme).toBe('dark');
  });
  it('contrastError carries a 400 status', () => {
    expect(contrastError(2).statusCode).toBe(400);
    expect(contrastError(2).message).toMatch(/4\.5/);
  });
});
