/**
 * F5-4 slice 8 — the metrics-api fetch wrappers (real module, mocked
 * global fetch): same-origin no-store GETs, defined-only query
 * building, and the typed MetricsApiError on non-ok responses.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MetricsApiError,
  fetchFlowIssues,
  fetchMetricsProjection,
} from '../../src/client/metrics-api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('metrics-api — fetch wrappers', () => {
  it('GETs same-origin with no-store and parses the JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ tasks: [], projects: [], global: {} }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchMetricsProjection();
    expect(result).toEqual({ tasks: [], projects: [], global: {} });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/metrics/projection',
      expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }),
    );
  });

  it('builds the query from DEFINED filters only', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ issues: [] }) });
    vi.stubGlobal('fetch', fetchMock);
    await fetchFlowIssues({ projectId: '3', from: undefined });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/metrics/flow-issues?projectId=3');
    await fetchMetricsProjection({ projectId: '1', model: 'model-x', outcome: undefined });
    expect(fetchMock.mock.calls[1]![0]).toBe(
      '/api/v1/metrics/projection?projectId=1&model=model-x',
    );
  });

  it('a non-ok response throws MetricsApiError with the status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect(fetchMetricsProjection()).rejects.toBeInstanceOf(MetricsApiError);
    await expect(fetchMetricsProjection()).rejects.toMatchObject({ statusCode: 401 });
  });
});
