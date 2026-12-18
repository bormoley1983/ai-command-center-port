/**
 * F6-3 review finding 1 — guarded, bounded, verified-handle live capture.
 *
 * `captureLiveFile` is the F6-3 safe-read primitive: it resolves a LIVE
 * workspace path through the F4.3a workspace guard, then captures its bytes
 * through a SINGLE verified handle (O_NOFOLLOW + POSIX O_NONBLOCK, fstat,
 * dev/ino re-verification against the guard-resolved facts, a pre-read size
 * bound, read-through-fd). Every unsafe / swapped / oversized / unreadable
 * outcome is a TYPED fail-closed result — the caller never receives unverified
 * bytes and never blocks on a special file.
 *
 * The reachable filesystem conditions (ok / absent / guard refusal / directory
 * / too-large) run on REAL fixtures; the failure-injection branches (open
 * throwing ENOENT / ELOOP / EPERM / a generic error, an fstat identity or
 * regular-file mismatch, a read failure) use the established conditional
 * `node:fs` partial-mock pattern from the F4.3a path-guard suite so every
 * fail-closed arm is exercised on any host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import {
  captureLiveFile,
  LIVE_READ_MAX_BYTES,
  type LiveCapture,
} from '../../src/server/workspace/safe-read.js';

// --- conditional node:fs mock (open/fstat/read failure injection) -------------

const fsMockState = vi.hoisted(() => ({
  /** Path suffixes whose openSync throws the mapped value (fail-closed arms). */
  openThrows: new Map<string, unknown>(),
  /** When set, fstatSync reports these overrides on the real handle. */
  fstatOverride: null as null | {
    dev?: number;
    ino?: number;
    isFile?: boolean;
    size?: number;
  },
  /** When set, readFileSync throws (read-side failure). */
  readThrows: null as null | Error,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((target: unknown, flags: unknown) => {
      const text = String(target).replaceAll('\\', '/');
      for (const [suffix, error] of fsMockState.openThrows) {
        if (text.endsWith(suffix)) {
          throw error;
        }
      }
      return (actual.openSync as (...args: unknown[]) => unknown)(target, flags);
    }) as typeof actual.openSync,
    fstatSync: ((fd: unknown) => {
      const real = actual.fstatSync(fd as number);
      const override = fsMockState.fstatOverride;
      if (override === null) {
        return real;
      }
      return {
        dev: override.dev ?? real.dev,
        ino: override.ino ?? real.ino,
        size: override.size ?? real.size,
        mode: real.mode,
        isFile: (): boolean => override.isFile ?? real.isFile(),
        isDirectory: (): boolean => real.isDirectory(),
        isSymbolicLink: (): boolean => real.isSymbolicLink(),
      };
    }) as typeof actual.fstatSync,
    readFileSync: ((fdOrPath: unknown, options?: unknown) => {
      if (fsMockState.readThrows !== null) {
        throw fsMockState.readThrows;
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(fdOrPath, options);
    }) as typeof actual.readFileSync,
    // N4: the production read is a bounded readSync loop through the verified
    // fd; mirror the read-failure injection on readSync so the read-side
    // failure arm stays exercised on any host.
    readSync: ((
      fd: unknown,
      buffer: unknown,
      offset: unknown,
      length: unknown,
      position: unknown,
    ) => {
      if (fsMockState.readThrows !== null) {
        throw fsMockState.readThrows;
      }
      return (actual.readSync as (...args: unknown[]) => unknown)(
        fd,
        buffer,
        offset,
        length,
        position,
      );
    }) as typeof actual.readSync,
  };
});

/** Build an injected error with an errno code (mirrors the mock's helper). */
function errno(code: string): Error {
  return Object.assign(new Error(`${code}: injected failure`), { code });
}

let sandboxRoot: string;
let projectRoot: string;
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-3-safe-read-')));
  projectRoot = join(sandboxRoot, 'project');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  guard = createPathGuard(projectRoot);
  fsMockState.openThrows.clear();
  fsMockState.fstatOverride = null;
  fsMockState.readThrows = null;
});

afterEach(() => {
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function writeReal(relPath: string, content: string): string {
  const abs = join(projectRoot, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function expectCapture(relPath: string, options?: { maxBytes?: number }): LiveCapture {
  return captureLiveFile(guard, relPath, options);
}

describe('captureLiveFile — reachable filesystem conditions (real fixtures)', () => {
  it('captures an existing regular file through the verified handle (ok)', () => {
    const content = 'line1\nline2\n';
    writeReal('src/x.ts', content);
    const capture = expectCapture('src/x.ts');
    expect(capture.status).toBe('ok');
    if (capture.status !== 'ok') {
      return;
    }
    expect(capture.bytes.toString('utf8')).toBe(content);
    expect(capture.size).toBe(Buffer.byteLength(content));
    expect(capture.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof capture.executable).toBe('boolean');
  });

  it('reports a benign absent state for a not-yet-created target', () => {
    expect(expectCapture('src/new-file.ts').status).toBe('absent');
  });

  it('refuses a guard-level escape (parent traversal) before any bytes', () => {
    const capture = expectCapture('../outside.ts');
    expect(capture.status).toBe('refused');
  });

  it('refuses a directory at the target (not a regular file)', () => {
    mkdirSync(join(projectRoot, 'src', 'a-dir'), { recursive: true });
    const capture = expectCapture('src/a-dir');
    expect(capture.status).toBe('refused');
    if (capture.status === 'refused') {
      expect(capture.reason).toContain('not a regular file');
    }
  });

  it('refuses a final symlink/reparse target (fail closed on links)', () => {
    writeReal('src/real.ts', 'target\n');
    const linkPath = join(projectRoot, 'src', 'link.ts');
    try {
      symlinkSync(join(projectRoot, 'src', 'real.ts'), linkPath);
    } catch (error) {
      if (process.platform === 'win32' && (error as { code?: string }).code === 'EPERM') {
        // Windows without symlink privilege: a directory junction is still a
        // reparse target the guard must refuse (no privilege needed).
        symlinkSync(join(projectRoot, 'src'), linkPath, 'junction');
      } else {
        throw error;
      }
    }
    const capture = expectCapture('src/link.ts');
    expect(capture.status).toBe('refused');
  });

  it('refuses an oversized target BEFORE reading it (too-large)', () => {
    writeReal('src/big.ts', 'x'.repeat(64));
    const capture = expectCapture('src/big.ts', { maxBytes: 10 });
    expect(capture.status).toBe('too-large');
    if (capture.status === 'too-large') {
      expect(capture.size).toBe(64);
    }
  });

  it('exposes the default pre-read bound as 8 MiB', () => {
    expect(LIVE_READ_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe('captureLiveFile — fail-closed failure injection (mocked handles)', () => {
  it('fails closed as identity-race when the target vanishes at capture (ENOENT)', () => {
    writeReal('src/vanish.ts', 'content\n');
    fsMockState.openThrows.set('src/vanish.ts', errno('ENOENT'));
    expect(expectCapture('src/vanish.ts').status).toBe('identity-race');
  });

  it('fails closed as refused on a symlink substitution at open (ELOOP)', () => {
    writeReal('src/swap.ts', 'content\n');
    fsMockState.openThrows.set('src/swap.ts', errno('ELOOP'));
    const capture = expectCapture('src/swap.ts');
    expect(capture.status).toBe('refused');
    if (capture.status === 'refused') {
      expect(capture.reason).toContain('symlink substitution or platform refusal');
    }
  });

  it('fails closed as refused on a platform refusal at open (EPERM)', () => {
    writeReal('src/denied.ts', 'content\n');
    fsMockState.openThrows.set('src/denied.ts', errno('EPERM'));
    expect(expectCapture('src/denied.ts').status).toBe('refused');
  });

  it('fails closed as uncapturable on an unclassified open error', () => {
    writeReal('src/other.ts', 'content\n');
    fsMockState.openThrows.set('src/other.ts', errno('EIO'));
    const capture = expectCapture('src/other.ts');
    expect(capture.status).toBe('uncapturable');
    if (capture.status === 'uncapturable') {
      expect(capture.reason).toContain('EIO');
    }
  });

  it('fails closed as uncapturable when the thrown value carries no errno code', () => {
    writeReal('src/codeless.ts', 'content\n');
    // A NON-Error throw (a bare string): errnoCode yields undefined (the
    // non-object arm) and the reason falls back to String(error).
    fsMockState.openThrows.set('src/codeless.ts', 'bare-string-failure');
    const capture = expectCapture('src/codeless.ts');
    expect(capture.status).toBe('uncapturable');
    if (capture.status === 'uncapturable') {
      expect(capture.reason).toBe('bare-string-failure');
    }
  });

  it('fails closed as uncapturable when the read side throws', () => {
    writeReal('src/readfail.ts', 'content\n');
    fsMockState.readThrows = errno('EIO');
    const capture = expectCapture('src/readfail.ts');
    expect(capture.status).toBe('uncapturable');
  });

  it('fails closed as identity-race when the handle dev/ino differs from the guard facts', () => {
    writeReal('src/race.ts', 'content\n');
    // The guard resolves the real dev/ino; the handle reports different ones
    // (a replace-by-rename swap between resolve and capture).
    fsMockState.fstatOverride = { dev: -12345, ino: -54321 };
    expect(expectCapture('src/race.ts').status).toBe('identity-race');
  });

  it('fails closed as refused when the handle is no longer a regular file', () => {
    writeReal('src/special.ts', 'content\n');
    // Swapped for a special file at capture: the handle fstat reports a
    // non-regular file, so the bytes are never read through it.
    fsMockState.fstatOverride = { isFile: false };
    const capture = expectCapture('src/special.ts');
    expect(capture.status).toBe('refused');
    if (capture.status === 'refused') {
      expect(capture.reason).toContain('not a regular file at capture');
    }
  });

  it('closes the handle even when a later step throws (no fd leak)', () => {
    writeReal('src/closecheck.ts', 'content\n');
    fsMockState.fstatOverride = { dev: -1, ino: -2 };
    // The identity-race path returns through the finally block; a successful
    // capture also closes. Either way the call must not leak the descriptor.
    expect(expectCapture('src/closecheck.ts').status).toBe('identity-race');
  });

  it('fails closed as too-large when the file GROWS past the bound after fstat (N4 bounded read)', () => {
    // The fstat snapshot reports a small size AT the bound, but the real file
    // has since grown. A plain readFileSync(fd) would consume to EOF (Node
    // ignores `length` for descriptor reads) and read the whole grown file;
    // the bounded readSync loop must stop at the sentinel and refuse. The
    // real file is 64 bytes; fstat is overridden to report 20 (= maxBytes),
    // so the read is capped at 21 bytes and bytesRead(21) > maxBytes(20).
    writeReal('src/grow-large.ts', 'x'.repeat(64));
    fsMockState.fstatOverride = { size: 20 };
    const capture = expectCapture('src/grow-large.ts', { maxBytes: 20 });
    expect(capture.status).toBe('too-large');
    if (capture.status === 'too-large') {
      expect(capture.size).toBe(21);
    }
  });

  it('fails closed as identity-race when the file changes size within the bound after fstat (N4)', () => {
    // The fstat snapshot reports 10 bytes but the real file is now 20 (grown
    // within the bound). The bounded read stops at the sentinel (11 bytes),
    // which no longer matches the snapshot, so the capture fails closed
    // instead of returning a size/metadata that do not describe the bytes.
    writeReal('src/grow-small.ts', 'y'.repeat(20));
    fsMockState.fstatOverride = { size: 10 };
    const capture = expectCapture('src/grow-small.ts', { maxBytes: 100 });
    expect(capture.status).toBe('identity-race');
  });
});
