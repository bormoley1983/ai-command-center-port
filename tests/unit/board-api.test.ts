/**
 * Client board API tests (F2): URL/header/body contract of every
 * board-api wrapper, the typed error mapping (F0 envelope ->
 * BoardApiError), and the network-failure conversion (busy states never
 * stick — F1 review finding 4).
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_COOKIE_NAME } from '../../src/shared/auth-contract.js';
import { UNREACHABLE_MESSAGE } from '../../src/client/auth.js';
import {
  BoardApiError,
  createCard,
  finishAttempt,
  getCard,
  getProject,
  listCards,
  listProjects,
  readEvents,
  registerProject,
  setUnauthorizedHandler,
  startAttempt,
  updateCard,
  getRetentionSettings,
  updateRetentionSettings,
  previewRetention,
  deleteRetentionHistory,
  listCleanupIntents,
} from '../../src/client/board-api.js';

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

let calls: RecordedCall[];

function stubFetch(response: Response | (() => Promise<Response>)): void {
  calls = [];
  vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init });
    return typeof response === 'function' ? await response() : response;
  }) as unknown as typeof fetch);
}

function okResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
  } as Response;
}

function errorResponse(status: number, payload: unknown, jsonRejects = false): Response {
  return {
    ok: false,
    status,
    json: async (): Promise<unknown> => {
      if (jsonRejects) {
        throw new Error('no body');
      }
      return payload;
    },
  } as Response;
}

function setCsrfCookie(): void {
  // The cookie name comes from the shared contract (never typed here —
  // redaction hazard); jsdom persists it for document.cookie reads.
  document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-value; path=/`;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = `${CSRF_COOKIE_NAME}=; Max-Age=0; path=/`;
});

describe('reads', () => {
  it('listProjects GETs /api/v1/projects same-origin', async () => {
    const payload = { projects: [] };
    stubFetch(okResponse(payload));
    await expect(listProjects()).resolves.toEqual(payload);
    expect(calls[0]!.url).toBe('/api/v1/projects');
    expect(calls[0]!.init?.method).toBe('GET');
    expect(calls[0]!.init?.credentials).toBe('same-origin');
  });

  it('getProject GETs the project detail by id', async () => {
    stubFetch(okResponse({ project: { id: 7 } }));
    await getProject(7);
    expect(calls[0]!.url).toBe('/api/v1/projects/7');
  });

  it('listCards builds the optional projectId filter', async () => {
    stubFetch(okResponse({ cards: [] }));
    await listCards();
    expect(calls[0]!.url).toBe('/api/v1/cards');
    await listCards(12);
    expect(calls[1]!.url).toBe('/api/v1/cards?projectId=12');
  });

  it('getCard GETs the card detail by id', async () => {
    stubFetch(okResponse({ card: { id: 3 }, attempts: [] }));
    await getCard(3);
    expect(calls[0]!.url).toBe('/api/v1/cards/3');
  });

  it('readEvents builds the cursor query (after always, limit optional)', async () => {
    stubFetch(okResponse({ events: [], nextCursor: 5 }));
    await readEvents(5);
    expect(calls[0]!.url).toBe('/api/v1/events?after=5');
    await readEvents(5, 50);
    expect(calls[1]!.url).toBe('/api/v1/events?after=5&limit=50');
  });
});

describe('mutations', () => {
  it('registerProject POSTs path+alias with CSRF and idempotency headers', async () => {
    setCsrfCookie();
    stubFetch(okResponse({ project: { id: 1 }, duplicate: false }));
    await registerProject('key-abc', { path: 'D:/DEV/x', alias: 'X' });
    expect(calls[0]!.url).toBe('/api/v1/projects');
    expect(calls[0]!.init?.method).toBe('POST');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-csrf-token']).toBe('csrf-token-value');
    expect(headers['idempotency-key']).toBe('key-abc');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      path: 'D:/DEV/x',
      alias: 'X',
    });
  });

  it('mutations without the CSRF cookie send an empty token header', async () => {
    stubFetch(okResponse({ project: { id: 1 }, duplicate: false }));
    await registerProject('key-abc', { path: 'x', alias: 'X' });
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('');
  });

  it('createCard POSTs under the project with title/details', async () => {
    stubFetch(okResponse({ card: { id: 2 }, duplicate: false }));
    await createCard('k', 9, { title: 'T', details: 'D' });
    expect(calls[0]!.url).toBe('/api/v1/projects/9/cards');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ title: 'T', details: 'D' });
  });

  it('updateCard PATCHes changes plus the expected revision', async () => {
    stubFetch(okResponse({ card: { id: 2 }, duplicate: false }));
    await updateCard('k', 4, { title: 'T', status: 'in_progress' }, 3);
    expect(calls[0]!.url).toBe('/api/v1/cards/4');
    expect(calls[0]!.init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      title: 'T',
      status: 'in_progress',
      expectedRevision: 3,
    });
  });

  it('startAttempt POSTs an empty body under the card', async () => {
    stubFetch(okResponse({ attempt: { id: 5 }, duplicate: false }));
    await startAttempt('k', 6);
    expect(calls[0]!.url).toBe('/api/v1/cards/6/attempts');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({});
  });

  it('finishAttempt POSTs status + optional summary', async () => {
    stubFetch(okResponse({ attempt: { id: 5 }, duplicate: false }));
    await finishAttempt('k', 5, { status: 'succeeded', resultSummary: 'ok' });
    expect(calls[0]!.url).toBe('/api/v1/attempts/5/finish');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      status: 'succeeded',
      resultSummary: 'ok',
    });
  });
});

describe('error mapping', () => {
  it('maps the F0 error envelope onto BoardApiError', async () => {
    stubFetch(
      errorResponse(409, {
        code: 'conflict',
        message: 'stale revision',
        correlationId: 'corr-123',
        retryable: false,
      }),
    );
    const error = await listProjects().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BoardApiError);
    const apiError = error as BoardApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.code).toBe('conflict');
    expect(apiError.message).toBe('stale revision');
    expect(apiError.correlationId).toBe('corr-123');
    expect(apiError.retryable).toBe(false);
  });

  it('falls back to a status-derived code when the body has none', async () => {
    stubFetch(errorResponse(503, {}));
    const error = await listProjects().catch((err: unknown) => err);
    expect((error as BoardApiError).code).toBe('http_503');
    expect((error as BoardApiError).message).toBe('API returned 503');
  });

  it('survives a non-JSON error body', async () => {
    stubFetch(errorResponse(500, {}, true));
    const error = await listProjects().catch((err: unknown) => err);
    expect((error as BoardApiError).code).toBe('http_500');
  });

  it('converts network rejections into retryable unreachable errors', async () => {
    stubFetch(async () => {
      throw new Error('socket hang up');
    });
    const error = await listProjects().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BoardApiError);
    expect((error as BoardApiError).status).toBe(0);
    expect((error as BoardApiError).code).toBe('unreachable');
    expect((error as BoardApiError).retryable).toBe(true);
    expect((error as BoardApiError).message).toBe(UNREACHABLE_MESSAGE);
  });
});

describe('unauthorized handling (F2 review finding 7)', () => {
  it('notifies the registered handler on a 401 and still throws the typed error', async () => {
    // An expired/revoked session must let the app shell re-probe and
    // fall back to the login view — the handler fires, and the caller
    // still receives the typed 401 (in-flight callers settle normally).
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    try {
      stubFetch(errorResponse(401, { code: 'unauthorized', message: 'Authentication required.' }));
      const error = await listProjects().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(BoardApiError);
      expect((error as BoardApiError).status).toBe(401);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      setUnauthorizedHandler(null);
    }
  });

  it('does not notify on non-401 errors', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    try {
      stubFetch(errorResponse(503, {}));
      await listProjects().catch(() => undefined);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      setUnauthorizedHandler(null);
    }
  });
});

describe('retention (F5-5 slice 6)', () => {
  it('getRetentionSettings GETs the project retention setting', async () => {
    stubFetch(okResponse({ retention: { projectId: 7, retentionMode: 'retain', revision: 2 } }));
    const page = await getRetentionSettings(7);
    expect(page.retention.retentionMode).toBe('retain');
    expect(calls[0]!.url).toBe('/api/v1/projects/7/retention');
    expect(calls[0]!.init?.method).toBe('GET');
  });

  it('updateRetentionSettings PUTs the mode with CSRF + idempotency headers', async () => {
    setCsrfCookie();
    stubFetch(
      okResponse({
        retention: { projectId: 7, retentionMode: 'retain', revision: 3 },
        duplicate: false,
      }),
    );
    await updateRetentionSettings('key-ret-1', 7, { mode: 'retain' });
    expect(calls[0]!.url).toBe('/api/v1/projects/7/retention');
    expect(calls[0]!.init?.method).toBe('PUT');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-token-value');
    expect(headers['idempotency-key']).toBe('key-ret-1');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ mode: 'retain' });
  });

  it('previewRetention GETs the deletion preview', async () => {
    stubFetch(okResponse({ preview: { projectId: 7, token: 'tok' } }));
    const page = await previewRetention(7);
    expect(page.preview.token).toBe('tok');
    expect(calls[0]!.url).toBe('/api/v1/projects/7/retention/preview');
    expect(calls[0]!.init?.method).toBe('GET');
  });

  it('deleteRetentionHistory POSTs the token with CSRF + idempotency headers', async () => {
    setCsrfCookie();
    stubFetch(okResponse({ deletion: { projectId: 7, cleanupIntentId: 3 }, duplicate: false }));
    await deleteRetentionHistory('key-del-1', 7, 'tok-abc');
    expect(calls[0]!.url).toBe('/api/v1/projects/7/retention/delete');
    expect(calls[0]!.init?.method).toBe('POST');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-token-value');
    expect(headers['idempotency-key']).toBe('key-del-1');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ token: 'tok-abc' });
  });

  it('listCleanupIntents builds the optional projectId filter', async () => {
    stubFetch(okResponse({ intents: [] }));
    await listCleanupIntents();
    expect(calls[0]!.url).toBe('/api/v1/retention/cleanup-intents');
    await listCleanupIntents(7);
    expect(calls[1]!.url).toBe('/api/v1/retention/cleanup-intents?projectId=7');
    expect(calls[1]!.init?.method).toBe('GET');
  });
});
