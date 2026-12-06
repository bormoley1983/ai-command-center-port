/**
 * Typed auth errors (F1).
 *
 * Every error carries an HTTP `statusCode`, so the F0 error contract
 * (mapErrorToEnvelope -> sendError) maps them without special cases:
 * 4xx statuses keep their status and a user-safe message; the envelope
 * code is normalized from the status vocabulary. Host commands (CLI)
 * catch the same errors and print `message`.
 *
 * Messages are deliberately generic where account existence or
 * credential validity must not leak (technical specification: "generic
 * auth[entication errors]").
 */

export class AuthError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
  }
}

/** Login failed: unknown account, wrong password, or rate-limited retry. */
export function invalidCredentialsError(): AuthError {
  return new AuthError(401, 'Invalid username or password');
}

/** No valid session for a protected route. */
export function authenticationRequiredError(): AuthError {
  return new AuthError(401, 'Authentication required. Sign in again.');
}

/** CSRF token missing or mismatched on a cookie-backed mutation. */
export function csrfFailedError(): AuthError {
  return new AuthError(403, 'CSRF token missing or invalid. Reload the page and retry.');
}

/**
 * Login attempt rate limit exceeded. `retryAfterSec` feeds the
 * Retry-After header at the route layer; the message stays generic.
 */
export function rateLimitedError(retryAfterSec: number): AuthError & { retryAfterSec: number } {
  const err = new AuthError(
    429,
    'Too many sign-in attempts. Wait before trying again.',
  ) as AuthError & { retryAfterSec: number };
  err.retryAfterSec = retryAfterSec;
  return err;
}

/** First-run setup was attempted but an account already exists. */
export function accountAlreadyExistsError(): AuthError {
  return new AuthError(
    409,
    'An account already exists. Use the host password-reset command to change credentials.',
  );
}

/** Password reset was attempted but no account exists yet. */
export function noAccountError(): AuthError {
  return new AuthError(409, 'No account exists yet. Run the host setup command first.');
}
