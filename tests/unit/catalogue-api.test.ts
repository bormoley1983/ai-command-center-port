import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as api from '../../src/client/catalogue-api.js';
vi.mock('../../src/client/auth.js', () => ({ readCsrfToken: () => 'tok' }));
const template = {
  id: 1,
  name: 'T',
  role: 'r',
  model: '',
  guidance: '',
  settings: {},
  revision: 1,
  createdAt: '',
  updatedAt: '',
};
const assignment = {
  id: 2,
  templateId: 1,
  projectId: 1,
  guidanceOverride: null,
  enabled: true,
  revision: 1,
  createdAt: '',
  updatedAt: '',
};
function stub(ok = true, status = 200, body: unknown = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, status, json: async () => body })),
  );
}
beforeEach(() => vi.unstubAllGlobals());
describe('catalogue-api', () => {
  it('reads and mutations return unwrapped payloads and send CSRF/idempotency headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const isList = url.endsWith('/templates') && !init?.method;
        const isAssignments = url.includes('/assignments') && !init?.method;
        return {
          ok: true,
          status:
            init?.method === 'POST' && url.endsWith('/templates')
              ? 201
              : init?.method && init.method !== 'GET' && !url.endsWith('/remove')
                ? 200
                : 200,
          json: async () =>
            isAssignments
              ? { assignments: [assignment] }
              : isList
                ? { templates: [template] }
                : {
                    template,
                    assignment,
                    effective: {
                      templateId: 1,
                      projectId: 1,
                      assigned: true,
                      enabled: true,
                      guidance: 'g',
                      settings: {},
                    },
                  },
        };
      }),
    );
    expect(await api.listTemplates()).toEqual([template]);
    expect(await api.listAssignments()).toEqual([
      {
        id: 2,
        templateId: 1,
        projectId: 1,
        guidanceOverride: null,
        enabled: true,
        revision: 1,
        createdAt: '',
        updatedAt: '',
      },
    ]);
    expect(await api.createTemplate({ name: 'T', role: 'r' })).toEqual(template);
    expect(await api.updateTemplate(1, { name: 'T', role: 'r', expectedRevision: 1 })).toEqual(
      template,
    );
    expect(await api.createAssignment({ templateId: 1, projectId: 1 })).toEqual(assignment);
    expect(await api.transferAssignment(2, 3, 1)).toEqual(assignment);
    expect((await api.fetchEffective(1, 1)).assigned).toBe(true);
    const headers = calls[2]!.init!.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('tok');
    expect(headers['idempotency-key']).toBeTruthy();
    expect(headers['content-type']).toBe('application/json');
  });
  it('remove functions handle 204 and errors throw', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 204, json: async () => ({}) })),
    );
    await api.removeAssignment(2, 1);
    await api.removeTemplate(1, 1, true);
    stub(false, 409, {});
    await expect(api.listTemplates()).rejects.toThrow('409');
    await expect(api.createTemplate({ name: 'X', role: 'r' })).rejects.toThrow('409');
  });
  it('removeTemplate default cascade flag', async () => {
    const calls: Array<RequestInit | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        calls.push(init);
        return { ok: true, status: 204, json: async () => ({}) };
      }),
    );
    await api.removeTemplate(1, 1);
    expect(JSON.parse(calls[0]!.body as string)).toEqual({
      expectedRevision: 1,
      confirm: true,
      cascade: false,
    });
  });
});
