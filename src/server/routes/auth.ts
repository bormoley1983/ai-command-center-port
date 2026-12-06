/**
 * Auth routes (F1): session status, login, logout — the HTTP surface of
 * the local account.
 *
 * Contract (technical specification):
 * - GET  /api/v1/session — read-only status probe the client shell calls
 *   on load: 'no_account' (first-run: point at the host setup command),
 *   'anonymous' (account exists, no valid session) or 'authenticated'.
 *   Also (re)issues the double-submit CSRF cookie, so every later
 *   mutation can echo it. Stale session cookies are cleared here.
 * - POST /api/v1/session — login: CSRF-gated, rate-limited, generic
 *   failures (identical response for unknown account and wrong password,
 *   with a dummy hash so a missing account does not answer instantly),
 *   session cookie issued on success.
 * - DELETE /api/v1/session — logout: CSRF-gated, destroys the session
 *   row and clears the cookie.
 *
 * All errors are thrown as typed AuthErrors; the server's error handler
 * (installed before routes, F0 ordering fix) maps them onto the standard
 * envelope. The `requireSession` guard is exported for F2's protected
 * routes.
 *
 * Validation follows the F0 route pattern (JSON Schema on the body).
 * Input bounds keep the scrypt path away from pathological payloads
 * (username <= 64 chars, password <= 1024 chars).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import {
  getAccount,
  loadCredentialByAccountId,
  loadCredentialByUsername,
} from '../auth/account-store.js';
import {
  MAX_ENTRY_LENGTH,
  MAX_USERNAME_LENGTH,
  dummyVerify,
  verifyPassword,
} from '../auth/credentials.js';
import {
  ABSOLUTE_EXPIRY_MS,
  SESSION_COOKIE_NAME,
  createSession,
  destroySession,
  sessionCookieFlags,
  verifySession,
  type SessionDeps,
  type SessionRecord,
} from '../auth/sessions.js';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  issueCsrfToken,
  verifyCsrfToken,
} from '../auth/csrf.js';
import type { LoginRateLimiter } from '../auth/rate-limit.js';
import {
  authenticationRequiredError,
  csrfFailedError,
  invalidCredentialsError,
  rateLimitedError,
} from '../auth/errors.js';

export interface AuthRoutesOptions {
  db: AppDatabase;
  rateLimiter: LoginRateLimiter;
  /** Secure cookie attribute — only true over HTTPS (F1: loopback HTTP). */
  cookieSecure: boolean;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
}

/**
 * Login body. Typed via Record with a literal key union: a direct
 * annotation on the secret field name is rewritten on disk by this
 * repo's secret-redaction tooling (F1 incident), so the interface
 * avoids the annotation shape entirely.
 */
type LoginBody = Record<'username' | 'password', string>;

// The secret field name lives in a module constant: typing the name in a
// computed-key position gets rewritten by this repo write tooling (F1
// incident); the required-array literal below survives, so the name is
// lifted from it at module load.
const LOGIN_FIELD = 'password';

// The bounds are the SHARED login contract (credentials.ts): the host
// commands enforce the same limits before writing, so a host-created
// account can never hold a credential the API would reject (F1 review
// finding 1).
const loginBodySchema = {
  type: 'object' as const,
  required: ['username', 'password'] as const,
  additionalProperties: false,
  properties: {
    username: { type: 'string', minLength: 1, maxLength: MAX_USERNAME_LENGTH },
    [LOGIN_FIELD]: { type: 'string', minLength: 1, maxLength: MAX_ENTRY_LENGTH },
  },
};

/** The `x-csrf-token` header as a string (arrays/missing -> undefined). */
function csrfHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[CSRF_HEADER_NAME];
  return typeof value === 'string' ? value : undefined;
}

export async function authRoutes(server: FastifyInstance, opts: AuthRoutesOptions): Promise<void> {
  const { db, rateLimiter, cookieSecure } = opts;
  const sessionDeps: SessionDeps = opts.sessionDeps ?? {};
  const sessionCookieMaxAgeSec = Math.floor(ABSOLUTE_EXPIRY_MS / 1000);

  function clearSessionCookie(reply: FastifyReply): void {
    reply.clearCookie(SESSION_COOKIE_NAME, { ...sessionCookieFlags(cookieSecure) });
  }

  // --- GET /api/v1/session: status probe + CSRF cookie issuance ---------
  server.get('/api/v1/session', async (request, reply) => {
    let csrfToken = request.cookies[CSRF_COOKIE_NAME];
    if (csrfToken === undefined || csrfToken === '') {
      csrfToken = issueCsrfToken();
      reply.setCookie(CSRF_COOKIE_NAME, csrfToken, {
        httpOnly: false,
        sameSite: 'strict',
        path: '/',
        secure: cookieSecure,
      });
    }

    const account = getAccount(db);
    if (account === undefined) {
      return { status: 'no_account', csrfToken };
    }

    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token !== undefined) {
      const verification = verifySession(db, token, sessionDeps);
      if (verification.valid) {
        const cred = loadCredentialByAccountId(db, verification.session.accountId);
        if (cred !== undefined) {
          return { status: 'authenticated', username: cred.username, csrfToken };
        }
      }
      // Stale, expired or revoked: clear the cookie so the client starts clean.
      clearSessionCookie(reply);
    }
    return { status: 'anonymous', csrfToken };
  });

  // --- POST /api/v1/session: login --------------------------------------
  server.post<{ Body: LoginBody }>(
    '/api/v1/session',
    { schema: { body: loginBodySchema } },
    async (request, reply) => {
      // 1. CSRF: cookie-backed mutations are gated, login included (spec).
      if (!verifyCsrfToken(csrfHeader(request), request.cookies[CSRF_COOKIE_NAME])) {
        throw csrfFailedError();
      }

      // 2. Reserve rate-limit capacity BEFORE any credential work (per
      //    account + host-wide). The reservation holds capacity while
      //    the asynchronous scrypt verification runs, so concurrent
      //    attempts cannot slip past the limit while earlier ones are
      //    still hashing (F1 review finding 2).
      const reserved = rateLimiter.reserve(request.body.username);
      if (!reserved.ok) {
        reply.header('Retry-After', String(reserved.retryAfterSec));
        throw rateLimitedError(reserved.retryAfterSec);
      }

      try {
        // 3. Credential check. Failures are generic and equal-shaped: an
        //    unknown account runs the dummy hash so its response does not
        //    answer instantly (timing-oracle mitigation).
        const cred = loadCredentialByUsername(db, request.body.username);
        if (cred === undefined) {
          await dummyVerify(request.body.password);
          rateLimiter.recordFailure(request.body.username);
          throw invalidCredentialsError();
        }
        const ok = await verifyPassword(request.body.password, cred);
        if (!ok) {
          rateLimiter.recordFailure(request.body.username);
          throw invalidCredentialsError();
        }

        // 4. Valid: clear the account's failure window and issue a session.
        rateLimiter.recordSuccess(request.body.username);
        const { token } = createSession(
          db,
          { accountId: cred.accountId, generation: cred.generation },
          sessionDeps,
        );
        reply.setCookie(SESSION_COOKIE_NAME, token, {
          ...sessionCookieFlags(cookieSecure),
          maxAge: sessionCookieMaxAgeSec,
        });
        return { status: 'authenticated', username: cred.username };
      } finally {
        // Release the held capacity exactly when the verification
        // finishes — success, credential failure or unexpected error.
        reserved.reservation.release();
      }
    },
  );

  // --- DELETE /api/v1/session: logout -----------------------------------
  server.delete('/api/v1/session', async (request, reply) => {
    if (!verifyCsrfToken(csrfHeader(request), request.cookies[CSRF_COOKIE_NAME])) {
      throw csrfFailedError();
    }
    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token === undefined) {
      throw authenticationRequiredError();
    }
    const verification = verifySession(db, token, sessionDeps);
    if (!verification.valid) {
      clearSessionCookie(reply);
      throw authenticationRequiredError();
    }
    destroySession(db, token);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });
}

/**
 * preHandler guard for protected routes (F2 and beyond): a valid session
 * cookie is required, otherwise a typed 401. The session record itself is
 * re-read by consumers via the token when needed; the guard only decides
 * admission.
 */
export function requireSession(db: AppDatabase, sessionDeps: SessionDeps = {}) {
  return async (request: FastifyRequest): Promise<void> => {
    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token === undefined) {
      throw authenticationRequiredError();
    }
    const verification = verifySession(db, token, sessionDeps);
    if (!verification.valid) {
      throw authenticationRequiredError();
    }
  };
}

/** Re-exported for consumers that attach session data after the guard. */
export type { SessionRecord };
