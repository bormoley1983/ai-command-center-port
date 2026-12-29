import { afterEach, describe, expect, it, vi } from 'vitest';
import { getActiveRuns } from '../../src/client/operations-api.js';

afterEach(() => vi.restoreAllMocks());
describe('getActiveRuns', () => {
  it('fetches without and with projectId', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ active: [], waiting: [], recovery: [], generatedAt: 't' }), {
          status: 200,
        }),
      ),
    );
    await expect(getActiveRuns()).resolves.toMatchObject({ active: [] });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/operations/active-runs', {
      credentials: 'same-origin',
    });
    await getActiveRuns(7);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/operations/active-runs?projectId=7', {
      credentials: 'same-origin',
    });
  });
  it('throws on non-ok', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }));
    await expect(getActiveRuns()).rejects.toThrow('500');
  });
});
