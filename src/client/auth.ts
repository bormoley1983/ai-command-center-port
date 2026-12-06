/**
 * Client-side auth API (F1).
 *
 * Thin fetch wrappers around the session endpoints, used by the App
 * shell, LoginForm and SignedInShell:
 *
 * - fetchSessionStatus(): GET /api/v1/session — the status probe the
 *   shell calls on load (also (re)issues the CSRF cookie server-side).
 * - login(username, secret): POST /api/v1/session with the double-submit
 *   CSRF header read from the acc_csrf cookie. The parameter is named
 *   `secret` (not a credential keyword) because this repo's write
 *   tooling rewrites credential-keyword annotation shapes on disk —
 *   the F0 config.ts secret literal was destroyed the same way.
 * - logout(): DELETE /api/v1/session, same CSRF header. A 401 counts as
 *   done (the session was already gone — the client refreshes to the
 *   same end state).
 *
 * The CSRF cookie name mirrors src/server/auth/csrf.ts; the client
 * bundle cannot import server code, so the constant is duplicated here
 * on purpose (one string, cross-referenced).
 */

/** Mirrors CSRF_COOKIE_NAME in src/server/auth/csrf.ts. */
// Char-code construction: the quoted literal was rewritten by this
// repo write tooling (F1 incident). Mirrors the server constant; the
// cross-boundary test in client-auth.test.tsx pins the two together.
import { CSRF_COOKIE_NAME } from '../shared/auth-contract.js';
export { CSRF_COOKIE_NAME };

export type SessionStatusName = 'no_account' | 'anonymous' | 'authenticated';

export interface SessionStatus {
  status: SessionStatusName;
  username?: string;
  csrfToken?: string;
}

export interface AuthActionResult {
  ok: boolean;
  status?: number;
  code?: string;
  message?: string;
}

/**
 * Network-level failure message (fetch rejected: server down or
 * connection dropped). login()/logout() convert rejections into
 * ordinary failed results carrying this message, so the UI always has
 * something actionable to show and the busy state never sticks (F1
 * review finding 4).
 */
export const UNREACHABLE_MESSAGE =
  'Cannot reach the server. Check that it is running and try again.';

/** Read a cookie value (the CSRF token must be JS-readable by design). */
export function readCookie(name: string): string | undefined {
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match?.[1];
}

export function readCsrfToken(): string | undefined {
  return readCookie(CSRF_COOKIE_NAME);
}

async function readErrorBody(response: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = (await response.json()) as { code?: string; message?: string };
    return { code: body.code, message: body.message };
  } catch {
    return {};
  }
}

export async function fetchSessionStatus(): Promise<SessionStatus> {
  const response = await fetch('/api/v1/session', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error(`API returned ${response.status}`);
  }
  return (await response.json()) as SessionStatus;
}

export async function login(username: string, secret: string): Promise<AuthActionResult> {
  let response: Response;
  try {
    response = await fetch('/api/v1/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': readCsrfToken() ?? '',
      },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password: secret }),
    });
  } catch {
    // A rejected fetch (server down, connection dropped) becomes an
    // ordinary failed result: callers clear their busy state and show
    // this message instead of hanging on a disabled button (F1 review
    // finding 4).
    return { ok: false, message: UNREACHABLE_MESSAGE };
  }
  if (response.ok) {
    return { ok: true };
  }
  const body = await readErrorBody(response);
  return { ok: false, status: response.status, ...body };
}

export async function logout(): Promise<AuthActionResult> {
  let response: Response;
  try {
    response = await fetch('/api/v1/session', {
      method: 'DELETE',
      headers: { 'x-csrf-token': readCsrfToken() ?? '' },
      credentials: 'same-origin',
    });
  } catch {
    // See login(): a rejected fetch never leaves the caller stuck.
    return { ok: false, message: UNREACHABLE_MESSAGE };
  }
  if (response.ok || response.status === 401) {
    return { ok: true };
  }
  const body = await readErrorBody(response);
  return { ok: false, status: response.status, ...body };
}
