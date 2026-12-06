/**
 * Dev proxy target resolution (F0 review item 10): the Vite dev proxy
 * must follow the documented backend host/port (HOST/PORT from the
 * environment / .env) instead of hardcoding port 3000.
 *
 * Plus the proxy contract from F1 review finding 3: the proxy must NOT
 * rewrite the Host header (changeOrigin: false), or the backend's
 * origin guard rejects every login POST coming through the dev server.
 */
import { describe, it, expect } from 'vitest';
import viteConfig, { devProxyTarget } from '../../vite.config.js';

interface ResolvedProxyConfig {
  server?: {
    proxy?: Record<string, { target: string; changeOrigin?: boolean }>;
  };
}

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

describe('dev proxy Host handling (F1 review finding 3)', () => {
  it('forwards the browser Host unchanged (changeOrigin: false)', () => {
    // The backend's origin guard requires Origin === http://<Host>. If
    // the proxy rewrote Host to the target (changeOrigin: true), the
    // backend would see Host=127.0.0.1:3000 against the browser's
    // Origin http://localhost:5173 and refuse every login POST with
    // 403 invalid_origin — sign-in through `npm run dev:client` would
    // never work. The forwarded Host (localhost:5173) is loopback, so
    // the Host guard accepts it and the pair matches.
    const resolved = (
      viteConfig as unknown as (env: { command: string; mode: string }) => ResolvedProxyConfig
    )({ command: 'serve', mode: 'development' });
    const proxy = resolved.server?.proxy?.['/api'];
    expect(proxy?.changeOrigin).toBe(false);
    expect(proxy?.target).toBe('http://127.0.0.1:3000');
  });
});
