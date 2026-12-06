/**
 * CSRF protection for cookie-backed mutations (F1, technical
 * specification: "require CSRF protection on cookie-backed mutations
 * including login and logout").
 *
 * Pattern: stateless double-submit.
 * - The server issues a random token into a JS-readable cookie
 *   (`acc_csrf`, NOT HttpOnly — the client must read it to echo it back).
 *   SameSite=Strict still applies.
 * - Every cookie-backed mutation must carry the same value in the
 *   `x-csrf-token` header; the server compares header vs cookie in
 *   constant time.
 *
 * Why this is enough here: an attacker cannot READ our cookies (same-origin
 * policy) so cannot fill the header, and cross-site requests do not SEND
 * the SameSite=Strict session cookie anyway — the header check is defense
 * in depth on top of SameSite, not the only line. No server-side state is
 * stored for the token (single-instance local app; a token store would add
 * a write per status probe for no gain at this threat level).
 *
 * The cookie is (re)issued by the session-status GET, which every client
 * load calls before any mutation.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

export { CSRF_COOKIE_NAME } from '../../shared/auth-contract.js';
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** A fresh 256-bit token, hex. */
export function issueCsrfToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Constant-time comparison of the header token against the cookie token.
 * False when either side is missing, empty, or length-mismatched (the
 * comparison itself never throws on length).
 */
export function verifyCsrfToken(
  headerValue: string | undefined,
  cookieValue: string | undefined,
): boolean {
  if (headerValue === undefined || cookieValue === undefined) {
    return false;
  }
  const header = Buffer.from(headerValue, 'utf8');
  const cookie = Buffer.from(cookieValue, 'utf8');
  if (header.length === 0 || header.length !== cookie.length) {
    return false;
  }
  return timingSafeEqual(header, cookie);
}
