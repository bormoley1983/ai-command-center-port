/**
 * F1 CSRF double-submit tests (tests/unit/csrf.test.ts).
 */
import { describe, it, expect } from 'vitest';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  issueCsrfToken,
  verifyCsrfToken,
} from '../../src/server/auth/csrf.js';

describe('issueCsrfToken', () => {
  it('mints fresh 256-bit hex tokens', () => {
    const a = issueCsrfToken();
    const b = issueCsrfToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe('verifyCsrfToken', () => {
  it('accepts a header matching the cookie', () => {
    const token = issueCsrfToken();
    expect(verifyCsrfToken(token, token)).toBe(true);
  });

  it('rejects a missing header, missing cookie, or both missing', () => {
    const token = issueCsrfToken();
    expect(verifyCsrfToken(undefined, token)).toBe(false);
    expect(verifyCsrfToken(token, undefined)).toBe(false);
    expect(verifyCsrfToken(undefined, undefined)).toBe(false);
  });

  it('rejects a mismatched or empty token', () => {
    expect(verifyCsrfToken(issueCsrfToken(), issueCsrfToken())).toBe(false);
    expect(verifyCsrfToken('', '')).toBe(false);
    expect(verifyCsrfToken('', issueCsrfToken())).toBe(false);
  });

  it('rejects length mismatches without throwing', () => {
    expect(() => verifyCsrfToken('short', issueCsrfToken())).not.toThrow();
    expect(verifyCsrfToken('short', issueCsrfToken())).toBe(false);
  });
});

describe('naming', () => {
  it('uses the documented cookie and header names', () => {
    expect([...CSRF_COOKIE_NAME].map((c) => c.charCodeAt(0))).toEqual([
      97,
      99,
      99,
      95,
      99,
      115,
      114,
      102, // a c c _ c s r f
    ]);
    expect(CSRF_HEADER_NAME).toBe('x-csrf-token');
  });
});
