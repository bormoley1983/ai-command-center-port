/**
 * Capability probe tests (F0 bootstrap).
 *
 * Probes must complete with a definitive status on every platform and never
 * throw. Platform-specific values are not asserted; only the contract:
 * definitive status, safe detail, and fail-closed semantics for unproven
 * capabilities. Failure paths are exercised with injected module mocks so
 * every branch is covered on a single platform.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  runCapabilityProbes,
  probeCanonicalIdentity,
  probeHardlinks,
  probeSymlinks,
  probeCaseSensitivity,
  probeReparseDetection,
  probeProcessSpawn,
  probeOrdinaryTermination,
  probeDetachedTermination,
  probeGroupTermination,
  probeGit,
  allProbes,
  type CapabilityResult,
} from '../../src/server/capabilities/index.js';

// --- Mock state (hoisted so vi.mock factories can see it) -----------------
const mockState = vi.hoisted(() => ({
  linkSyncError: null as Error | null,
  symlinkSyncError: null as Error | null,
  /** When true, symlinkSync becomes a no-op (file never created). */
  symlinkNoop: false,
  /** When set, lstatSync returns this stub instead of the real stat. */
  lstatStub: null as { isSymbolicLink: () => boolean; reparsePoint?: boolean } | null,
  realpathError: null as Error | null,
  /** When set, realpathSync returns this value instead of resolving. */
  realpathValue: null as string | null,
  /** When set, realpathSync consults this function (per-path control). */
  realpathByPath: null as ((p: string) => string) | null,
  /** When set, mkdtempSync throws (sandbox creation failure). */
  mkdtempError: null as Error | null,
  /** When set, statSync throws (used for the case-sensitivity catch path). */
  statSyncError: null as Error | null,
  /** When set, statSync returns this stub (case fact / link-count paths). */
  statSyncResult: null as { isFile?: () => boolean; nlink?: number } | null,
  /** When set, readFileSync returns this content for every read. */
  readFileSyncImpl: null as ((path: unknown) => string) | null,
  /** When set, writeFileSync throws for paths containing this substring. */
  writeFileSyncErrorOn: null as string | null,
  spawnSyncImpl: null as ((...args: unknown[]) => unknown) | null,
  spawnImpl: null as ((...args: unknown[]) => unknown) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: ((...args: Parameters<typeof actual.linkSync>) => {
      if (mockState.linkSyncError) {
        throw mockState.linkSyncError;
      }
      return actual.linkSync(...args);
    }) as typeof actual.linkSync,
    symlinkSync: ((...args: Parameters<typeof actual.symlinkSync>) => {
      if (mockState.symlinkSyncError) {
        throw mockState.symlinkSyncError;
      }
      if (mockState.symlinkNoop) {
        return undefined;
      }
      return actual.symlinkSync(...args);
    }) as typeof actual.symlinkSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      if (mockState.lstatStub) {
        return mockState.lstatStub as ReturnType<typeof actual.lstatSync>;
      }
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    realpathSync: ((...args: Parameters<typeof actual.realpathSync>) => {
      if (mockState.realpathError) {
        throw mockState.realpathError;
      }
      if (mockState.realpathByPath) {
        return mockState.realpathByPath(String(args[0]));
      }
      if (mockState.realpathValue !== null) {
        return mockState.realpathValue;
      }
      return actual.realpathSync(...args);
    }) as typeof actual.realpathSync,
    mkdtempSync: ((...args: Parameters<typeof actual.mkdtempSync>) => {
      if (mockState.mkdtempError) {
        throw mockState.mkdtempError;
      }
      return actual.mkdtempSync(...args);
    }) as typeof actual.mkdtempSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      if (mockState.statSyncError) {
        throw mockState.statSyncError;
      }
      if (mockState.statSyncResult) {
        return mockState.statSyncResult as ReturnType<typeof actual.statSync>;
      }
      return actual.statSync(...args);
    }) as typeof actual.statSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (mockState.readFileSyncImpl) {
        return mockState.readFileSyncImpl(args[0]) as ReturnType<typeof actual.readFileSync>;
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (
        mockState.writeFileSyncErrorOn !== null &&
        String(args[0]).includes(mockState.writeFileSyncErrorOn)
      ) {
        throw errno('EACCES');
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: ((...args: unknown[]) => {
      if (mockState.spawnSyncImpl) {
        return mockState.spawnSyncImpl(...args);
      }
      return (actual.spawnSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.spawnSync,
    spawn: ((...args: unknown[]) => {
      if (mockState.spawnImpl) {
        return mockState.spawnImpl(...args);
      }
      return (actual.spawn as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.spawn,
  };
});

beforeEach(() => {
  mockState.linkSyncError = null;
  mockState.symlinkSyncError = null;
  mockState.symlinkNoop = false;
  mockState.lstatStub = null;
  mockState.realpathError = null;
  mockState.realpathValue = null;
  mockState.realpathByPath = null;
  mockState.mkdtempError = null;
  mockState.statSyncError = null;
  mockState.statSyncResult = null;
  mockState.readFileSyncImpl = null;
  mockState.writeFileSyncErrorOn = null;
  mockState.spawnSyncImpl = null;
  mockState.spawnImpl = null;
});

function expectDefinitive(result: CapabilityResult): void {
  expect(['supported', 'unsupported', 'unproven']).toContain(result.status);
  expect(result.id).toBeTruthy();
  expect(result.detail.length).toBeGreaterThan(0);
  expect(['filesystem', 'process', 'tool']).toContain(result.category);
}

function errno(code: string): Error {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/**
 * Run `fn` with `process.platform` faked, so platform-conditional probe
 * branches are exercised on every host platform (coverage parity between
 * Windows and POSIX runners). Restores the original value afterwards.
 */
function withPlatform<T>(platform: string, fn: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

describe('individual probes (real environment)', () => {
  it('canonical identity probe completes', () => {
    expectDefinitive(probeCanonicalIdentity());
  });

  it('hardlink probe completes', () => {
    expectDefinitive(probeHardlinks());
  });

  it('symlink probe completes without throwing (Windows may refuse)', () => {
    expectDefinitive(probeSymlinks());
  });

  it('case sensitivity probe completes and carries a fact when reliable', () => {
    const result = probeCaseSensitivity();
    expectDefinitive(result);
    if (result.status === 'supported') {
      expect(result.facts).toBeDefined();
      expect(typeof result.facts?.caseSensitive).toBe('boolean');
    }
  });

  it('reparse detection probe completes (platform-dependent)', () => {
    expectDefinitive(probeReparseDetection());
  });

  it('process spawn probe completes', () => {
    expectDefinitive(probeProcessSpawn());
  });

  it('detached termination probe completes and supports termination', async () => {
    const result = await probeDetachedTermination();
    expectDefinitive(result);
    // On any machine able to run these tests, a detached child can be
    // started and killed; anything else is an environment defect.
    expect(result.status).toBe('supported');
  }, 20_000);

  it('git probe completes', () => {
    expectDefinitive(probeGit());
  });
});

describe('canonical identity failure paths', () => {
  it('reports unsupported when realpath yields a non-absolute path', () => {
    mockState.realpathValue = 'relative/not/absolute';
    const result = probeCanonicalIdentity();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('absolute');
  });

  it('reports unproven when realpath throws', () => {
    mockState.realpathError = errno('EACCES');
    const result = probeCanonicalIdentity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  });
});

describe('hardlink failure paths', () => {
  it('reports unsupported when link creation is refused', () => {
    mockState.linkSyncError = errno('EPERM');
    const result = probeHardlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('EPERM');
    expect(result.detail).toContain('disabled');
  });

  it('reports unknown code when the refusal carries none', () => {
    mockState.linkSyncError = new Error('refused');
    const result = probeHardlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('unknown');
  });

  it('reports unsupported when link content does not match', () => {
    // The link is created but reads back wrong content: the probe must not
    // claim inode-sharing support.
    mockState.readFileSyncImpl = (): string => 'wrong-content';
    const result = probeHardlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('did not share');
  });
});

describe('symlink failure paths', () => {
  it('reports unsupported when symlink creation is refused', () => {
    mockState.symlinkSyncError = errno('EPERM');
    const result = probeSymlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('EPERM');
  });

  it('reports unknown code when the refusal carries none', () => {
    mockState.symlinkSyncError = new Error('refused');
    const result = probeSymlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('unknown');
  });

  it('reports supported when lstat detects the symlink', () => {
    mockState.symlinkNoop = true;
    mockState.lstatStub = { isSymbolicLink: (): boolean => true };
    const result = probeSymlinks();
    expect(result.status).toBe('supported');
    expect(result.detail).toContain('detected via lstat');
  });

  it('reports unproven when lstat does not report the symlink', () => {
    mockState.symlinkNoop = true;
    mockState.lstatStub = { isSymbolicLink: (): boolean => false };
    const result = probeSymlinks();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('does not report');
  });

  it('reports unproven when probing throws unexpectedly', () => {
    mockState.symlinkNoop = true;
    // symlinkNoop without an lstat stub: real lstatSync throws ENOENT
    // because the file was never created.
    const result = probeSymlinks();
    expect(result.status).toBe('unproven');
  });
});

describe('case sensitivity failure paths', () => {
  it('reports case-sensitive fact when the case variant is a distinct path', () => {
    // ENOENT for the case variant is evidence of case-sensitivity; the
    // write-through signal must confirm coexistence (mocked so the
    // outcome is deterministic on every host filesystem).
    mockState.statSyncError = errno('ENOENT');
    mockState.readFileSyncImpl = (): string => 'upper';
    const result = probeCaseSensitivity();
    expect(result.status).toBe('supported');
    expect(result.facts?.caseSensitive).toBe(true);
    expect(result.detail).toContain('case-sensitive');
  });

  it('reports case-insensitive fact when the case variant aliases the original', () => {
    // A successful stat plus a clobbering write-through proves
    // case-insensitivity on every host filesystem (mocked).
    mockState.statSyncResult = { isFile: (): boolean => true };
    mockState.readFileSyncImpl = (): string => 'lower';
    const result = probeCaseSensitivity();
    expect(result.status).toBe('supported');
    expect(result.facts?.caseSensitive).toBe(false);
    expect(result.detail).toContain('case-insensitive');
  });

  it('reports unproven for non-ENOENT lookup errors (not evidence)', () => {
    // An access-denied lookup says nothing about case sensitivity; the
    // probe must fail closed instead of guessing.
    mockState.statSyncError = errno('EACCES');
    const result = probeCaseSensitivity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('not evidence');
  });

  it('reports unproven on contradictory signals', () => {
    // Stat says "same file" but the write-through says "coexist":
    // contradictory evidence must never resolve to a fact.
    mockState.statSyncResult = { isFile: (): boolean => true };
    mockState.readFileSyncImpl = (): string => 'upper';
    const result = probeCaseSensitivity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('contradictory');
  });

  it('reports unproven when the write outcome contradicts the lookup', () => {
    // Lookup says "distinct path" but the write-through clobbered the
    // original: contradictory evidence, never a fact.
    mockState.statSyncResult = { isFile: (): boolean => false };
    mockState.readFileSyncImpl = (): string => 'clobbered';
    const result = probeCaseSensitivity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('contradictory');
  });

  it('reports unproven when the case-variant write fails', () => {
    // A failed write-through is not evidence either way; fail closed.
    mockState.writeFileSyncErrorOn = 'caseprobe.txt';
    const result = probeCaseSensitivity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('case-variant write failed');
  });

  it('reports unproven when sandbox creation fails', () => {
    mockState.mkdtempError = errno('EACCES');
    const result = probeCaseSensitivity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  });
});

describe('reparse detection failure paths (platform faked for parity)', () => {
  // Every branch runs on every host platform by faking process.platform, so
  // coverage does not depend on the CI runner's OS — the win32 junction
  // branch is otherwise unreachable on POSIX hosts and left the module
  // below the 90% per-module gate there.

  it('reports not-applicable on non-Windows platforms (platform faked)', () => {
    // Covers the POSIX early-return branch on any host platform.
    const result = withPlatform('linux', probeReparseDetection);
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('not applicable');
  });

  it('reports unsupported when junction creation is refused', () => {
    mockState.symlinkSyncError = errno('EPERM');
    const result = withPlatform('win32', probeReparseDetection);
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('disabled');
  });

  it('reports unknown code when the refusal carries none', () => {
    mockState.symlinkSyncError = new Error('refused');
    const result = withPlatform('win32', probeReparseDetection);
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('unknown');
  });

  it('reports unproven when junction is not detected', () => {
    mockState.symlinkNoop = true;
    mockState.lstatStub = { isSymbolicLink: (): boolean => false };
    const result = withPlatform('win32', probeReparseDetection);
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('not detected');
  });

  it('reports supported when lstat flags a reparse point', () => {
    mockState.symlinkNoop = true;
    mockState.lstatStub = { isSymbolicLink: (): boolean => false, reparsePoint: true };
    const result = withPlatform('win32', probeReparseDetection);
    expect(result.status).toBe('supported');
    expect(result.detail).toContain('detected');
  });

  it('reports unproven when sandbox creation fails', () => {
    mockState.mkdtempError = errno('EACCES');
    const result = withPlatform('win32', probeReparseDetection);
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  });
});

describe('process spawn failure paths', () => {
  it('reports unproven on unexpected exit status', () => {
    mockState.spawnSyncImpl = (): unknown => ({ status: 7, stdout: '', stderr: '' });
    const result = probeProcessSpawn();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('7');
  });

  it('reports unproven when spawnSync throws', () => {
    mockState.spawnSyncImpl = (): never => {
      throw errno('ENOENT');
    };
    const result = probeProcessSpawn();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  });
});

describe('detached termination failure paths', () => {
  it('reports unproven when the deadline expires before termination', async () => {
    // Real child that outlives a 50ms deadline; the kill delay never fires
    // before the probe resolves.
    const result = await probeDetachedTermination({ timeoutMs: 50, killDelayMs: 60_000 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('timed out');
  }, 10_000);

  it('reports unproven when the child exits before the kill', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = new EventEmitter() as EventEmitter & { kill: (s: string) => boolean };
      child.kill = (): boolean => true;
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    };
    const result = await probeDetachedTermination({ killDelayMs: 60_000, timeoutMs: 5_000 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('before termination');
  }, 10_000);

  it('reports unproven when spawn throws synchronously', async () => {
    mockState.spawnImpl = (): never => {
      throw errno('ENOENT');
    };
    const result = await probeDetachedTermination({ killDelayMs: 50, timeoutMs: 500 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  }, 10_000);

  it('reports unproven when the child emits an error event', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = new EventEmitter() as EventEmitter & { kill: (s: string) => boolean };
      child.kill = (): boolean => true;
      queueMicrotask(() => child.emit('error', errno('ENOENT')));
      return child;
    };
    const result = await probeDetachedTermination({ killDelayMs: 60_000, timeoutMs: 5_000 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('spawn failed');
  }, 10_000);

  it('reports unsupported when the child cannot be killed', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = new EventEmitter() as EventEmitter & { kill: (s: string) => boolean };
      child.kill = (): boolean => false; // kill refused
      return child;
    };
    const result = await probeDetachedTermination({ killDelayMs: 20, timeoutMs: 5_000 });
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('could not be terminated');
  }, 10_000);
});

/**
 * A fake ChildProcess for spawnImpl-driven failure paths: an
 * EventEmitter with a kill method and a stdout emitter.
 */
function fakeChildProcess(): EventEmitter & {
  kill: (signal: string) => boolean;
  stdout: EventEmitter | null;
} {
  const child = new EventEmitter() as EventEmitter & {
    kill: (signal: string) => boolean;
    stdout: EventEmitter | null;
  };
  child.kill = (): boolean => true;
  child.stdout = new EventEmitter();
  return child;
}

describe('process group termination (F4.4)', () => {
  it('proves the group kill in the real environment (child AND grandchild die)', async () => {
    const result = await probeGroupTermination();
    expectDefinitive(result);
    // On any machine able to run these tests, a detached group can be
    // killed tree-wide; anything else is an environment defect (the
    // same precedent as the detached-termination probe).
    expect(result.status).toBe('supported');
    expect(result.facts?.groupKilled).toBe(true);
    expect(result.facts?.bothDead).toBe(true);
    expect(result.detail).toContain('child AND grandchild');
  }, 30_000);

  it('reports unsupported when the group kill is refused (and reaps the child)', async () => {
    let captured: import('node:child_process').ChildProcess | undefined;
    const result = await probeGroupTermination({
      killImpl: (): boolean => false,
      onChild: (child) => {
        captured = child;
      },
    });
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('refused');
    expect(result.facts?.killRefused).toBe(true);

    // The safety net must reap the surviving child.
    const exited = await new Promise<boolean>((resolveExit) => {
      if (!captured) {
        resolveExit(false);
        return;
      }
      const timer = setTimeout(() => resolveExit(false), 5_000);
      captured.once('exit', () => {
        clearTimeout(timer);
        resolveExit(true);
      });
    });
    expect(exited).toBe(true);
  }, 20_000);

  it('reports unproven when processes survive the group kill (and reaps the child)', async () => {
    const result = await probeGroupTermination({
      isDeadImpl: (): boolean => false, // nothing ever dies (mocked)
      verifyWindowMs: 300,
    });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('survived');
  }, 20_000);

  it('reports unproven when the deadline expires before the child reports', async () => {
    // A fake child that never emits: the deadline resolves it.
    mockState.spawnImpl = (): unknown => fakeChildProcess();
    const result = await probeGroupTermination({ timeoutMs: 100 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('timed out');
  }, 10_000);

  it('reports unproven when the child exits before reporting its pids', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = fakeChildProcess();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    };
    const result = await probeGroupTermination({ timeoutMs: 200 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('timed out');
  }, 10_000);

  it('reports unproven when spawn throws synchronously', async () => {
    mockState.spawnImpl = (): never => {
      throw errno('ENOENT');
    };
    const result = await probeGroupTermination({ timeoutMs: 500 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('probe failed');
  }, 10_000);

  it('reports unproven when the child emits an error event', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = fakeChildProcess();
      queueMicrotask(() => child.emit('error', errno('ENOENT')));
      return child;
    };
    const result = await probeGroupTermination({ timeoutMs: 5_000 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('spawn failed');
  }, 10_000);

  it('reports unproven when the child reports unparseable ids', async () => {
    mockState.spawnImpl = (): unknown => {
      const child = fakeChildProcess();
      queueMicrotask(() => child.stdout?.emit('data', Buffer.from('not-json\n')));
      return child;
    };
    const result = await probeGroupTermination({ timeoutMs: 5_000 });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('did not report its process ids');
  }, 10_000);

  it('exercises the Windows taskkill branch on any host (platform faked)', async () => {
    // The platform stub must hold across the ASYNC probe (withPlatform
    // is synchronous and would restore too early), so the win32 branch
    // runs deterministically on every host.
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      // win32 success path: taskkill reports success; the mocked
      // deadness check confirms both pids died.
      mockState.spawnSyncImpl = (): unknown => ({ status: 0, stdout: '', stderr: '' });
      const supported = await probeGroupTermination({ isDeadImpl: (): boolean => true });
      expect(supported.status).toBe('supported');

      // win32 failure path: taskkill unavailable -> refused.
      mockState.spawnSyncImpl = (): never => {
        throw errno('ENOENT');
      };
      const refused = await probeGroupTermination();
      expect(refused.status).toBe('unsupported');
      expect(refused.detail).toContain('refused');
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  }, 20_000);

  it('exercises the POSIX group-kill branch on any host (platform faked)', async () => {
    // Platform stub held across the async probe + process.kill spied:
    // the POSIX branch runs deterministically on every host.
    const killSpy = vi.spyOn(process, 'kill');
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      // POSIX success path: kill(-pid) accepted; deadness confirmed.
      killSpy.mockImplementation((() => true) as unknown as typeof process.kill);
      const supported = await probeGroupTermination({ isDeadImpl: (): boolean => true });
      expect(supported.status).toBe('supported');

      // POSIX refusal path: kill(-pid) throws (ESRCH) -> refused.
      killSpy.mockImplementation((() => {
        throw errno('ESRCH');
      }) as unknown as typeof process.kill);
      const refused = await probeGroupTermination();
      expect(refused.status).toBe('unsupported');
      expect(refused.detail).toContain('refused');
    } finally {
      killSpy.mockRestore();
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  }, 20_000);
});

describe('git failure paths', () => {
  it('reports unsupported when git exits non-zero', () => {
    mockState.spawnSyncImpl = (): unknown => ({ status: 1, stdout: '', stderr: 'boom' });
    const result = probeGit();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('disabled');
  });

  it('reports unsupported when git is not installed', () => {
    mockState.spawnSyncImpl = (): never => {
      throw errno('ENOENT');
    };
    const result = probeGit();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('probe failed');
  });

  it('reports unsupported when stdout is not a version string', () => {
    mockState.spawnSyncImpl = (): unknown => ({ status: 0, stdout: 'not git', stderr: '' });
    const result = probeGit();
    expect(result.status).toBe('unsupported');
  });
});

describe('missing probe directory (F2 review finding 5)', () => {
  // A read path (the project detail route) must NEVER recreate a
  // workspace root that was moved or deleted after registration: the
  // probes fail closed and the directory stays absent.

  it('reports unproven without creating a missing probe directory', () => {
    const missing = join(tmpdir(), 'acc-cap-missing', 'nested', 'deep');
    const result = probeCanonicalIdentity({ dir: missing });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('never create');
    expect(existsSync(missing)).toBe(false);
    rmSync(join(tmpdir(), 'acc-cap-missing'), { recursive: true, force: true });
  });

  it('every filesystem probe fails closed on a missing directory', () => {
    const missing = join(tmpdir(), 'acc-cap-missing-all');
    const probes = [
      probeCanonicalIdentity,
      probeHardlinks,
      probeSymlinks,
      probeCaseSensitivity,
      probeReparseDetection,
    ] as const;
    for (const probe of probes) {
      // The reparse probe is platform-gated; fake win32 for parity so
      // the missing-directory guard runs on every host platform.
      const result = withPlatform('win32', () => probe({ dir: missing }));
      expect(result.status).toBe('unproven');
      expect(result.detail).toContain('never create');
    }
    expect(existsSync(missing)).toBe(false);
    rmSync(missing, { recursive: true, force: true });
  });
});

describe('probe report', () => {
  it('runs every probe and assembles a report', async () => {
    const report = await runCapabilityProbes();
    expect(report.platform).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(new Date(report.probedAt).toISOString()).toBe(report.probedAt);
    expect(report.results).toHaveLength(allProbes.length);
    for (const result of report.results) {
      expectDefinitive(result);
    }
  }, 30_000);

  it('isSupported only returns true for supported capabilities', async () => {
    const report = await runCapabilityProbes();
    expect(report.isSupported('fs.canonical-identity')).toBe(
      report.results.some((r) => r.id === 'fs.canonical-identity' && r.status === 'supported'),
    );
    // Unknown ids are never supported (fail-closed).
    expect(report.isSupported('fs.does-not-exist')).toBe(false);
  }, 30_000);

  it('process spawn is supported on any machine running the tests', async () => {
    const report = await runCapabilityProbes();
    // If this fails, the test environment itself is broken.
    expect(report.isSupported('process.spawn')).toBe(true);
  }, 30_000);

  it('canonical identity is supported (fundamental fs requirement)', async () => {
    const report = await runCapabilityProbes();
    expect(report.isSupported('fs.canonical-identity')).toBe(true);
  }, 30_000);

  it('scopes filesystem probes to the requested directory (probedIn)', async () => {
    // F0 review item 8: results must be scoped to the directory actually
    // exercised, so consumers can re-probe a workspace on another volume.
    const scopeDir = mkdtempSync(join(tmpdir(), 'acc-cap-scope-'));
    try {
      const report = await runCapabilityProbes({ probeDir: scopeDir });
      const fsResults = report.results.filter((r) => r.category === 'filesystem');
      expect(fsResults.length).toBeGreaterThan(0);
      for (const result of fsResults) {
        // The reparse probe reports its scope even on the POSIX
        // not-applicable path; every fs probe records probedIn.
        expect(result.probedIn).toBe(resolve(scopeDir));
      }
    } finally {
      rmSync(scopeDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('canonical identity alias resolution (F0 review item 8)', () => {
  it('reports unproven when no link type can be created', () => {
    // File symlinks AND the junction fallback both refused: plain-realpath
    // support alone must not claim canonical alias resolution.
    mockState.symlinkSyncError = errno('EPERM');
    const result = probeCanonicalIdentity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('alias resolution');
  });

  it('reports unproven when the alias resolves to a different canonical path', () => {
    // A link that resolves somewhere else must NOT count as verified
    // canonical identity (fail-closed on mismatched resolution).
    mockState.realpathByPath = (p: string): string =>
      p.includes('alias') ? '/somewhere/else' : '/canonical/path';
    const result = probeCanonicalIdentity();
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('did not resolve to the same canonical path');
  });

  it('verifies alias resolution in the real environment', () => {
    const result = probeCanonicalIdentity();
    if (result.status === 'supported') {
      expect(result.facts?.aliasResolutionVerified).toBe(true);
      expect(result.detail).toMatch(/symlink|junction/);
    }
  });
});

describe('hardlink link-count verification (F0 review item 8)', () => {
  it('verifies inode and link count in the real environment', () => {
    const result = probeHardlinks();
    if (result.status === 'supported') {
      expect(result.facts?.inodeShared).toBe(true);
      expect(result.facts?.linkCountVerified).toBe(true);
    }
  });

  it('reports unsupported when the link count is not verifiable', () => {
    // Content and inode match but stat reports nlink=1: consumers need a
    // working link count, so this stays fail-closed.
    mockState.statSyncResult = { nlink: 1 };
    const result = probeHardlinks();
    expect(result.status).toBe('unsupported');
    expect(result.detail).toContain('did not share');
  });
});

describe('detached termination honesty (F0 review item 9)', () => {
  it('reports ordinary termination separately from detached termination', async () => {
    // The two probes must report distinct capability ids and launch-mode
    // facts; consumers gate on the fact they actually need.
    const [ordinary, detached] = await Promise.all([
      probeOrdinaryTermination(),
      probeDetachedTermination(),
    ]);
    expect(ordinary.id).toBe('process.termination');
    expect(detached.id).toBe('process.detached-termination');
    expect(ordinary.facts?.launchedDetached).toBe(false);
    expect(detached.facts?.launchedDetached).toBe(true);
    for (const result of [ordinary, detached]) {
      expect(result.status).toBe('supported');
      expect(result.facts?.terminatedOnDemand).toBe(true);
      expect(result.facts?.exitVerified).toBe(true);
      expect(result.detail).toContain('exit verified');
    }
  }, 20_000);

  it('reports unproven for a child that exits spontaneously', async () => {
    // Real child that exits immediately: the probe must NOT count this as
    // a successful termination.
    const result = await probeDetachedTermination({
      childScript: 'process.exit(0)',
      killDelayMs: 5_000,
      timeoutMs: 10_000,
    });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('exited before termination probe completed');
  }, 15_000);

  it('verifies the exit reason on confirmed termination', async () => {
    const result = await probeDetachedTermination();
    expect(result.status).toBe('supported');
    expect(result.detail).toContain('exit verified');
    expect(result.facts?.launchedDetached).toBe(true);
    expect(result.facts?.terminatedOnDemand).toBe(true);
    expect(result.facts?.exitVerified).toBe(true);
  }, 20_000);

  it('kills the child when the deadline expires (no survivor)', async () => {
    // The deadline must not resolve while leaving a live probe child.
    let captured: import('node:child_process').ChildProcess | undefined;
    const result = await probeDetachedTermination({
      timeoutMs: 100,
      killDelayMs: 60_000,
      onChild: (child) => {
        captured = child;
      },
    });
    expect(result.status).toBe('unproven');
    expect(result.detail).toContain('timed out');

    // The safety-net kill must reap the child: wait for its exit event.
    const exited = await new Promise<boolean>((resolveExit) => {
      if (!captured) {
        resolveExit(false);
        return;
      }
      const timer = setTimeout(() => resolveExit(false), 5_000);
      captured.once('exit', () => {
        clearTimeout(timer);
        resolveExit(true);
      });
    });
    expect(exited).toBe(true);
  }, 15_000);
});
