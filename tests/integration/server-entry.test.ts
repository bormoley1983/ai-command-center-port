/**
 * Server entry tests (F0 review item 7): startup, shutdown and
 * main-module detection are testable, injected code, so the entry file
 * can be instrumented instead of excluded from coverage. The compiled
 * entry's real-process behavior (listen, signals, exit) is additionally
 * exercised by `npm run smoke:dist` on all three platforms.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  createShutdownHandler,
  installShutdownHandlers,
  isMainModule,
  runMain,
  startServer,
} from '../../src/server/index.js';

let server: FastifyInstance | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  if (server !== undefined) {
    await server.close();
    server = undefined;
  }
});

/** Ask the OS for a currently-free TCP port (bind :0, read, release). */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe('startServer', () => {
  it('binds the given port, serves /health and closes cleanly', async () => {
    const port = await getFreePort();
    server = await startServer({ port, host: '127.0.0.1', db: null });
    expect(server.server.listening).toBe(true);

    const res = await server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);

    await server.close();
    server = undefined;
  });

  it('falls back to the configured port and loopback host when unmodified', async () => {
    // Re-import the entry with a stubbed PORT so the module-level config
    // parse picks up an OS-assigned free port; startServer() with no
    // port/host overrides must bind exactly that. db: null keeps the F0
    // health-check focus off the database (F1 wiring has its own suite).
    const port = await getFreePort();
    vi.stubEnv('PORT', String(port));
    vi.resetModules();
    const mod = await import('../../src/server/index.js');
    server = await mod.startServer({ db: null });

    const address = server.server.address();
    const boundPort = typeof address === 'object' && address !== null ? address.port : -1;
    expect(boundPort).toBe(port);

    await server.close();
    server = undefined;
  });

  it('starts with an owned database (startup staged-cleanup runs) and closes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p08-entry-'));
    try {
      const port = await getFreePort();
      server = await startServer({ port, host: '127.0.0.1', dbPath: join(dir, 'app.db') });
      expect(server.server.listening).toBe(true);
      await server.close();
      // Closing again must not throw against the closed owned database:
      // the staged-cleanup timer was cleared by the first onClose.
      await expect(server.close()).resolves.toBeUndefined();
      server = undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isMainModule', () => {
  const entryPath = fileURLToPath(new URL('../../src/server/index.ts', import.meta.url));
  const otherPath = fileURLToPath(new URL('../../src/server/config.ts', import.meta.url));

  it('is false under the test runner', () => {
    expect(isMainModule()).toBe(false);
  });

  it('is true when argv[1] points at this module', () => {
    const original = process.argv[1];
    try {
      process.argv[1] = entryPath;
      expect(isMainModule()).toBe(true);
    } finally {
      process.argv[1] = original;
    }
  });

  it('is false for a different entry or a missing argv[1]', () => {
    const original = process.argv[1];
    try {
      process.argv[1] = otherPath;
      expect(isMainModule()).toBe(false);
      delete process.argv[1];
      expect(isMainModule()).toBe(false);
    } finally {
      process.argv[1] = original;
    }
  });

  it('is false when the argv path cannot be resolved', () => {
    const original = process.argv[1];
    try {
      process.argv[1] = 'Z:/definitely/not/a/real/path.ts';
      expect(isMainModule()).toBe(false);
    } finally {
      process.argv[1] = original;
    }
  });
});

describe('createShutdownHandler', () => {
  function fakeServer(closeImpl: () => Promise<void>): FastifyInstance {
    return { close: closeImpl } as unknown as FastifyInstance;
  }

  it('closes the server and exits 0 on a signal', async () => {
    let closed = 0;
    const exits: number[] = [];
    const handler = createShutdownHandler(
      fakeServer(async () => {
        closed += 1;
      }),
      {
        exit: (code) => {
          exits.push(code);
        },
      },
    );
    handler('SIGTERM');
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect(closed).toBe(1);
  });

  it('exits 1 when close fails', async () => {
    const exits: number[] = [];
    const handler = createShutdownHandler(
      fakeServer(async () => {
        throw new Error('close failed');
      }),
      {
        exit: (code) => {
          exits.push(code);
        },
      },
    );
    handler('SIGINT');
    await vi.waitFor(() => expect(exits).toEqual([1]));
  });

  it('ignores a second signal while shutting down', async () => {
    let resolveClose: (() => void) | undefined;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    let closed = 0;
    const exits: number[] = [];
    const handler = createShutdownHandler(
      fakeServer(() => {
        closed += 1;
        return closePromise;
      }),
      {
        exit: (code) => {
          exits.push(code);
        },
      },
    );

    handler('SIGTERM');
    handler('SIGTERM');
    expect(closed).toBe(1);

    resolveClose?.();
    await vi.waitFor(() => expect(exits).toEqual([0]));
  });
});

describe('installShutdownHandlers', () => {
  it('registers SIGINT/SIGTERM handlers whose invocation closes the server, and the disposer removes them', async () => {
    const port = await getFreePort();
    server = await startServer({ port, host: '127.0.0.1', db: null });

    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const exits: number[] = [];
    const dispose = installShutdownHandlers(server, {
      exit: (code) => {
        exits.push(code);
      },
    });

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);

    // Invoke the installed handler directly instead of emitting a real
    // signal (emitting would also trigger the test runner's own listeners).
    const listeners = process.listeners('SIGTERM');
    const installed = listeners[listeners.length - 1];
    (installed as NodeJS.SignalsListener)('SIGTERM');

    await vi.waitFor(() => expect(exits).toEqual([0]));
    server = undefined; // the handler already closed it

    dispose();
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });
});

describe('runMain', () => {
  it('starts the server and installs shutdown handlers with the exit spy', async () => {
    const fake = { close: async () => {} } as unknown as FastifyInstance;
    let installedServer: FastifyInstance | undefined;
    let installedDeps: { exit?: (code: number) => void } | undefined;

    const result = await runMain({
      start: async () => fake,
      install: (srv, deps) => {
        installedServer = srv;
        installedDeps = deps;
        return (): void => {};
      },
      exit: () => {},
    });

    expect(result).toBe(fake);
    expect(installedServer).toBe(fake);
    expect(typeof installedDeps?.exit).toBe('function');
  });

  it('logs and exits 1 when startup fails', async () => {
    const exits: number[] = [];
    const result = await runMain({
      start: async () => {
        throw new Error('bind failed');
      },
      install: (): (() => void) => (): void => {},
      exit: (code) => {
        exits.push(code);
      },
    });
    expect(exits).toEqual([1]);
    expect(result).toBeUndefined();
  });

  it('uses the real startServer and process.exit defaults when deps are omitted', async () => {
    // Fresh module instance with a stubbed PORT so the default start path
    // (startServer with config.port) binds an OS-assigned free port.
    // DB_PATH is stubbed to an in-memory database so the default start's
    // F1 database wiring never touches the working tree (the auth routes
    // come up empty; this test is about start/exit defaults).
    const port = await getFreePort();
    vi.stubEnv('PORT', String(port));
    vi.stubEnv('DB_PATH', ':memory:');
    vi.resetModules();
    const mod = await import('../../src/server/index.js');

    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    try {
      // Default install path: installShutdownHandlers registers real
      // process listeners; verify and remove them again.
      const sigintBefore = process.listenerCount('SIGINT');
      const sigtermBefore = process.listenerCount('SIGTERM');
      const srv = await mod.runMain({});
      expect(srv).toBeDefined();
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);

      // Cleanup: remove the handlers runMain installed (last registered)
      // and close the real server.
      const sigtermListeners = process.listeners('SIGTERM');
      process.off('SIGTERM', sigtermListeners[sigtermListeners.length - 1]);
      const sigintListeners = process.listeners('SIGINT');
      process.off('SIGINT', sigintListeners[sigintListeners.length - 1]);
      await srv?.close();
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);

      // Default exit path: a failing start logs and calls process.exit(1).
      await mod.runMain({
        start: async () => {
          throw new Error('bind failed');
        },
      });
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('createShutdownHandler default exit', () => {
  it('calls process.exit(0) after a successful close when no exit is injected', async () => {
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    try {
      const fake = {
        close: async () => {},
      } as unknown as FastifyInstance;
      const handler = createShutdownHandler(fake);
      handler('SIGTERM');
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    } finally {
      exitSpy.mockRestore();
    }
  });
});
