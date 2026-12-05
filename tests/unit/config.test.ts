/**
 * Configuration parsing and production guards (F0 review fix).
 *
 * Guards verified here:
 * - the documented development SESSION_SECRET default is rejected in
 *   production (fail-closed instead of silently shipping a known secret);
 * - a non-loopback HOST is rejected in production until the R1 LAN
 *   milestone;
 * - the port must be a valid integer in 1..65535.
 *
 * Each case re-imports the config module with stubbed environment so the
 * module-level parse runs fresh under the guarded conditions.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { DEFAULT_SESSION_SECRET } from '../../src/server/config.js';

async function loadConfig(): Promise<typeof import('../../src/server/config.js')> {
  vi.resetModules();
  return import('../../src/server/config.js');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('config production guards', () => {
  it('rejects the default development SESSION_SECRET in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', DEFAULT_SESSION_SECRET);
    await expect(loadConfig()).rejects.toThrow(/SESSION_SECRET/);
  });

  it('rejects a missing SESSION_SECRET in production (default is not enough)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', '');
    await expect(loadConfig()).rejects.toThrow(/SESSION_SECRET/);
  });

  it('rejects a non-loopback HOST in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', 'an-explicit-secret-of-sufficient-length');
    vi.stubEnv('HOST', '0.0.0.0');
    await expect(loadConfig()).rejects.toThrow(/loopback/i);
  });

  it('accepts an explicit secret and loopback host in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', 'an-explicit-secret-of-sufficient-length');
    vi.stubEnv('HOST', '127.0.0.1');
    const mod = await loadConfig();
    expect(mod.config.nodeEnv).toBe('production');
    expect(mod.config.host).toBe('127.0.0.1');
  });

  it('keeps the development default secret in development (documented convenience)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const mod = await loadConfig();
    expect(mod.config.sessionSecret).toBe(DEFAULT_SESSION_SECRET);
  });
});

describe('config field validation', () => {
  it('rejects out-of-range ports', async () => {
    vi.stubEnv('PORT', '99999');
    await expect(loadConfig()).rejects.toThrow();
  });

  it('rejects non-numeric ports', async () => {
    vi.stubEnv('PORT', 'not-a-port');
    await expect(loadConfig()).rejects.toThrow();
  });

  it('treats an empty PORT as unset (falls back to the default)', async () => {
    vi.stubEnv('PORT', '');
    const mod = await loadConfig();
    expect(mod.config.port).toBe(3000);
  });

  it('treats an empty NODE_ENV as unset (falls back to the development default)', async () => {
    vi.stubEnv('NODE_ENV', '');
    const mod = await loadConfig();
    expect(mod.config.nodeEnv).toBe('development');
  });

  it('defaults to the loopback host and port 3000', async () => {
    vi.stubEnv('NODE_ENV', '');
    const mod = await loadConfig();
    expect(mod.config.host).toBe('127.0.0.1');
    expect(mod.config.port).toBe(3000);
  });
});
