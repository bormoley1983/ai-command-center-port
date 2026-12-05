/**
 * Host-header parsing and loopback allowlist unit tests.
 *
 * Regression guard for the F0 review finding that a naive split(':')
 * misparsed bracketed IPv6 Host headers ("[::1]:3000" -> "["), rejecting
 * legitimate IPv6 loopback requests.
 */
import { describe, it, expect } from 'vitest';
import {
  parseHostHeader,
  isLoopbackHostname,
  explicitBindAddress,
} from '../../src/server/loopback.js';

describe('parseHostHeader', () => {
  it('extracts the hostname from host:port forms', () => {
    expect(parseHostHeader('localhost:3000')).toBe('localhost');
    expect(parseHostHeader('127.0.0.1:8080')).toBe('127.0.0.1');
    expect(parseHostHeader('localhost')).toBe('localhost');
  });

  it('parses bracketed IPv6 hosts with and without a port', () => {
    expect(parseHostHeader('[::1]:3000')).toBe('::1');
    expect(parseHostHeader('[::1]')).toBe('::1');
    expect(parseHostHeader('[2001:db8::1]:3000')).toBe('2001:db8::1');
  });

  it('returns undefined for malformed or empty input', () => {
    expect(parseHostHeader('')).toBeUndefined();
    expect(parseHostHeader('[::1')).toBeUndefined(); // unbalanced bracket
    expect(parseHostHeader('[]')).toBeUndefined(); // empty bracketed host
    expect(parseHostHeader('[]:3000')).toBeUndefined();
    expect(parseHostHeader('[::1]junk')).toBeUndefined(); // garbage after bracket
    expect(parseHostHeader(':3000')).toBeUndefined(); // empty hostname
  });
});

describe('isLoopbackHostname', () => {
  it('accepts the documented loopback allowlist', () => {
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
  });

  it('rejects everything else (fail-closed)', () => {
    expect(isLoopbackHostname('evil.example.com')).toBe(false);
    expect(isLoopbackHostname('0.0.0.0')).toBe(false);
    expect(isLoopbackHostname('127.0.0.2')).toBe(false); // strict allowlist, not 127/8
    expect(isLoopbackHostname('2001:db8::1')).toBe(false);
    expect(isLoopbackHostname('')).toBe(false);
  });
});

describe('explicitBindAddress', () => {
  it('normalizes localhost to an explicit IPv4 loopback address', () => {
    expect(explicitBindAddress('localhost')).toBe('127.0.0.1');
  });

  it('passes explicit loopback addresses through unchanged', () => {
    expect(explicitBindAddress('127.0.0.1')).toBe('127.0.0.1');
    expect(explicitBindAddress('::1')).toBe('::1');
  });
});
