/**
 * Dev proxy target resolution (F0 review item 10): the Vite dev proxy
 * must follow the documented backend host/port (HOST/PORT from the
 * environment / .env) instead of hardcoding port 3000.
 */
import { describe, it, expect } from 'vitest';
import { devProxyTarget } from '../../vite.config.js';

describe('devProxyTarget', () => {
  it('defaults to the documented backend host/port', () => {
    expect(devProxyTarget({})).toBe('http://127.0.0.1:3000');
  });

  it('follows a custom PORT from the environment', () => {
    expect(devProxyTarget({ PORT: '4100' })).toBe('http://127.0.0.1:4100');
  });

  it('follows a custom HOST from the environment', () => {
    expect(devProxyTarget({ HOST: 'localhost', PORT: '4100' })).toBe('http://localhost:4100');
  });

  it('treats empty/whitespace values as unset (documented defaults apply)', () => {
    expect(devProxyTarget({ HOST: '  ', PORT: '' })).toBe('http://127.0.0.1:3000');
  });
});
