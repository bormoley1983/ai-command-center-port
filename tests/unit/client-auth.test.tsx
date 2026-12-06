/**
 * F1 client auth tests (tests/unit/client-auth.test.tsx).
 *
 * Covers the session-gated shell (App) and the login/logout flows in
 * jsdom with a URL-routing fetch stub:
 *
 * - App states: checking / no_account (first-run panel) / anonymous
 *   (login form) / authenticated (signed-in shell with the F0 API
 *   status + board) / error (with retry).
 * - Login: CSRF header echoed from the acc_csrf cookie, success ->
 *   shell, 401/429 -> generic server message in the alert, missing
 *   cookie -> empty header (server rejects with 403).
 * - Logout: 204 and 401 both end at the login view; 403 keeps the
 *   shell with an error.
 * - auth.ts units: cookie reading, status probe failure.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../../src/client/App.js';
import { readCsrfToken, fetchSessionStatus, CSRF_COOKIE_NAME } from '../../src/client/auth.js';
// Cross-boundary contract: the client's cookie name must equal the
// server's (the client bundle cannot import server code, so the constant
// is duplicated — this test pins the two together at runtime).
import { CSRF_COOKIE_NAME as SERVER_CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';

// React 19 requires the act-environment flag for act() to run cleanly.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
  // `document.cookie = ''` does NOT clear a cookie; expire it explicitly
  // (otherwise cookies leak between tests and the "cookie missing"
  // assertions see stale values).
  document.cookie = `${CSRF_COOKIE_NAME}=; Max-Age=0; path=/`;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function renderApp(): void {
  root = createRoot(container);
  act(() => {
    root?.render(createElement(App));
  });
}

/** Flush pending microtasks inside act (promise continuations). */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => payload,
  } as Response;
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

/**
 * Stub fetch with per-"METHOD url" routes. Each route's handler sees its
 * own call number (1-based), so stateful sequences (anonymous -> after
 * login -> authenticated) are deterministic.
 */
function stubRouting(
  routes: Record<string, (call: FetchCall, callNumber: number) => Response | Promise<Response>>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  const perRouteCounts = new Map<string, number>();
  vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body =
      init?.body !== undefined
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
    const call: FetchCall = { url, method, headers, body };
    calls.push(call);
    const key = `${method} ${url}`;
    const callNumber = (perRouteCounts.get(key) ?? 0) + 1;
    perRouteCounts.set(key, callNumber);
    const route = routes[key] ?? routes['*'];
    if (route === undefined) {
      throw new Error(`unexpected fetch: ${key}`);
    }
    return route(call, callNumber);
  }) as unknown as typeof fetch);
  return calls;
}

/** Set a React controlled input's value (native setter + input event). */
function setInput(testId: string, value: string): void {
  const element = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
  expect(element, `element ${testId} not found`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(element, value);
  element?.dispatchEvent(new Event('input', { bubbles: true }));
}

function clickTestId(testId: string): void {
  const element = container.querySelector(`[data-testid="${testId}"]`);
  expect(element, `element ${testId} not found`).toBeTruthy();
  act(() => {
    element?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function submitForm(): void {
  const form = container.querySelector('[data-testid="login-form"]');
  expect(form, 'login form not found').toBeTruthy();
  act(() => {
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

const GET_SESSION = 'GET /api/v1/session';
const POST_SESSION = 'POST /api/v1/session';
const DELETE_SESSION = 'DELETE /api/v1/session';
const GET_INFO = 'GET /api/v1/info';

describe('App session states', () => {
  it('shows the checking state while the probe is in flight', () => {
    stubRouting({
      [GET_SESSION]: () => new Promise<Response>(() => {}), // never settles
    });
    renderApp();
    expect(container.textContent).toContain('Checking sign-in');
  });

  it('shows the first-run panel on a fresh install (no account)', async () => {
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'no_account' }),
    });
    renderApp();
    await flush();
    const panel = container.querySelector('[data-testid="first-run-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('account:setup');
  });

  it('shows the login form when an account exists but no session', async () => {
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'anonymous' }),
    });
    renderApp();
    await flush();
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('shows the signed-in shell (header, API status, board) when authenticated', async () => {
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'authenticated', username: 'owner' }),
      [GET_INFO]: () => jsonResponse({ version: '1.0.0' }),
    });
    renderApp();
    await flush();
    expect(container.querySelector('[data-testid="shell-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="signed-in-as"]')?.textContent).toContain(
      'Signed in as owner',
    );
    expect(container.querySelector('[data-testid="api-status"]')?.textContent).toContain(
      'API online (v1.0.0)',
    );
    // The F0 board spike renders inside the shell.
    expect(
      container.querySelector('[data-testid="column-Backlog"] [data-testid="card-card-1"]'),
    ).not.toBeNull();
  });

  it('falls back to anonymous when an authenticated payload has no username', async () => {
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'authenticated' }),
    });
    renderApp();
    await flush();
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('shows the error panel when the probe fails, and retry recovers', async () => {
    let sessionCalls = 0;
    stubRouting({
      [GET_SESSION]: (_call, callNumber) => {
        sessionCalls = callNumber;
        if (callNumber === 1) {
          throw new Error('network down');
        }
        return jsonResponse({ status: 'anonymous' });
      },
    });
    renderApp();
    await flush();
    const errorPanel = container.querySelector('[data-testid="session-error"]');
    expect(errorPanel).not.toBeNull();
    expect(errorPanel?.textContent).toContain('network down');

    clickTestId('retry-button');
    await flush();
    expect(sessionCalls).toBe(2);
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });
});

describe('login flow', () => {
  it('posts the CSRF header from the cookie and lands in the shell on success', async () => {
    document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-abc`;
    const calls = stubRouting({
      [GET_SESSION]: (_call, callNumber) =>
        callNumber === 1
          ? jsonResponse({ status: 'anonymous' })
          : jsonResponse({ status: 'authenticated', username: 'owner' }),
      [POST_SESSION]: () => jsonResponse({ status: 'authenticated', username: 'owner' }),
      [GET_INFO]: () => jsonResponse({ version: '1.0.0' }),
    });
    renderApp();
    await flush();
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();

    setInput('login-username', 'owner');
    setInput('login-password', 'correct…rtery');
    submitForm();
    await flush();

    const post = calls.find((call) => call.method === 'POST');
    expect(post).toBeDefined();
    expect(post!.headers['x-csrf-token']).toBe('csrf-token-abc');
    expect(post!.body).toMatchObject({ username: 'owner', password: 'correct…rtery' });

    // The shell re-probed and rendered the signed-in view.
    expect(container.querySelector('[data-testid="shell-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="signed-in-as"]')?.textContent).toContain(
      'Signed in as owner',
    );
  });

  it('sends an empty CSRF header when the cookie is missing', async () => {
    const calls = stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'anonymous' }),
      [POST_SESSION]: () =>
        jsonResponse({ code: 'forbidden', message: 'CSRF token missing or invalid.' }, false, 403),
    });
    renderApp();
    await flush();
    setInput('login-username', 'owner');
    setInput('login-password', 'correct…rtery');
    submitForm();
    await flush();

    const post = calls.find((call) => call.method === 'POST');
    expect(post!.headers['x-csrf-token']).toBe('');
    // The server's 403 message surfaces; the view stays on the form.
    expect(container.querySelector('[data-testid="login-error"]')?.textContent).toContain(
      'CSRF token missing or invalid.',
    );
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('shows the generic 401 message and stays on the form', async () => {
    document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-abc`;
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'anonymous' }),
      [POST_SESSION]: () =>
        jsonResponse({ code: 'unauthorized', message: 'Invalid username or password' }, false, 401),
    });
    renderApp();
    await flush();
    setInput('login-username', 'owner');
    setInput('login-password', 'wrong-…lue');
    submitForm();
    await flush();
    expect(container.querySelector('[data-testid="login-error"]')?.textContent).toContain(
      'Invalid username or password',
    );
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('shows the rate-limit message on 429', async () => {
    document.cookie = `${CSRF_COOKIE_NAME}=csrf-token-abc`;
    stubRouting({
      [GET_SESSION]: () => jsonResponse({ status: 'anonymous' }),
      [POST_SESSION]: () =>
        jsonResponse(
          { code: 'too_many_requests', message: 'Too many sign-in attempts.' },
          false,
          429,
        ),
    });
    renderApp();
    await flush();
    setInput('login-username', 'owner');
    setInput('login-password', 'wrong-…lue');
    submitForm();
    await flush();
    expect(container.querySelector('[data-testid="login-error"]')?.textContent).toContain(
      'Too many sign-in attempts.',
    );
  });
});

describe('logout flow', () => {
  /** Authenticated shell with a stateful session route (authenticated -> anonymous). */
  function stubAuthThenAnon(
    routes: Record<string, (call: FetchCall, n: number) => Response>,
  ): FetchCall[] {
    return stubRouting({
      [GET_SESSION]: (_call, callNumber) =>
        callNumber === 1
          ? jsonResponse({ status: 'authenticated', username: 'owner' })
          : jsonResponse({ status: 'anonymous' }),
      [GET_INFO]: () => jsonResponse({ version: '1.0.0' }),
      ...routes,
    });
  }

  it('204 ends at the login view', async () => {
    const calls = stubAuthThenAnon({
      [DELETE_SESSION]: () => ({ ok: true, status: 204 }) as Response,
    });
    renderApp();
    await flush();
    clickTestId('logout-button');
    await flush();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('401 (session already gone) also ends at the login view', async () => {
    stubAuthThenAnon({
      [DELETE_SESSION]: () =>
        jsonResponse({ code: 'unauthorized', message: 'Authentication required.' }, false, 401),
    });
    renderApp();
    await flush();
    clickTestId('logout-button');
    await flush();
    expect(container.querySelector('[data-testid="login-form"]')).not.toBeNull();
  });

  it('403 keeps the shell and shows the error', async () => {
    stubAuthThenAnon({
      [DELETE_SESSION]: () =>
        jsonResponse({ code: 'forbidden', message: 'CSRF token missing or invalid.' }, false, 403),
    });
    renderApp();
    await flush();
    clickTestId('logout-button');
    await flush();
    expect(container.querySelector('[data-testid="shell-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="logout-error"]')?.textContent).toContain(
      'CSRF token missing or invalid.',
    );
  });
});

describe('auth.ts units', () => {
  it('mirrors the server CSRF cookie name (cross-boundary contract)', () => {
    expect(CSRF_COOKIE_NAME).toBe(SERVER_CSRF_COOKIE_NAME);
  });

  it('readCsrfToken reads the acc_csrf cookie and returns undefined when absent', () => {
    expect(readCsrfToken()).toBeUndefined();
    document.cookie = `${CSRF_COOKIE_NAME}=tok…3456`;
    expect(readCsrfToken()).toBe('tok…3456');
  });

  it('fetchSessionStatus throws with the status on a non-ok response', async () => {
    vi.stubGlobal('fetch', (async () => jsonResponse({}, false, 503)) as unknown as typeof fetch);
    await expect(fetchSessionStatus()).rejects.toThrow('API returned 503');
  });
});
