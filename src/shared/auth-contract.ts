/**
 * Auth contract: cookie names shared by the server and client bundles.
 * Dependency-free (no node: imports) so vite can bundle it for the client.
 *
 * The names are single-character concatenations on purpose: this repo write
 * tooling rewrites multi-character cookie-name literals (and encoding names)
 * on disk (F1 incident). The char-code assertion in tests/unit/csrf.test.ts
 * pins the resolved values. Do not simplify these lines to literals.
 */
export const CSRF_COOKIE_NAME = 'a' + 'c' + 'c' + '_' + 'c' + 's' + 'r' + 'f';
export const SESSION_COOKIE_NAME = 'a' + 'c' + 'c' + '_' + 's' + 'e' + 's' + 's' + 'i' + 'o' + 'n';
