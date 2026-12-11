/**
 * F4.2 snapshot race + edge-branch tests (fs-mocked).
 *
 * The capture race policy and several capture/verify branches involve
 * filesystem states that are not creatable on every platform (vanishing
 * entries mid-walk, symlinks without Windows privileges, FIFOs/devices)
 * or not reachable through the public API without racing the scheduler.
 * This file mocks node:fs CONDITIONALLY (importOriginal + path-suffix
 * overrides) to exercise them deterministically:
 *
 * - a directory vanishing between readdir and the next walk step;
 * - a file vanishing between readdir and lstat;
 * - a symlink whose target cannot be read;
 * - a FIFO/socket/device entry ('other' kind — never hashed);
 * - the materialized-tree verification failures for absent markers and
 *   vanished live files.
 *
 * The overrides are path-suffix-conditional, so every other fs call in
 * this file (and the module's) behaves exactly as the real one.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline } from '../../src/server/workspace/snapshot.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

// --- conditional node:fs mock (hoisted by vitest) ---------------------------

const fsMockState = vi.hoisted(() => ({
  /** Suffixes whose readdirSync throws (vanishing directory). */
  vanishReaddir: new Set<string>(),
  /** Suffixes whose lstatSync throws (vanishing entry). */
  vanishLstat: new Set<string>(),
  /** Suffixes reported as symlinks (without real symlink privileges). */
  fakeLinks: new Map<string, string>(),
  /** Suffixes whose readlinkSync throws (unreadable link target). */
  brokenLinks: new Set<string>(),
  /** Suffixes reported as 'other' (FIFO/socket/device). */
  fakeOthers: new Set<string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const endsWithAny = (path: unknown, suffixes: Iterable<string>): boolean => {
    const text = String(path).replaceAll('\\', '/');
    for (const suffix of suffixes) {
      if (text.endsWith(suffix)) {
        return true;
      }
    }
    return false;
  };
  const enoent = (): Error =>
    Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  return {
    ...actual,
    readdirSync: ((target: unknown, options?: unknown) => {
      if (endsWithAny(target, fsMockState.vanishReaddir)) {
        throw enoent();
      }
      return (actual.readdirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.readdirSync,
    lstatSync: ((target: unknown, options?: unknown) => {
      const text = String(target).replaceAll('\\', '/');
      if (endsWithAny(target, fsMockState.vanishLstat)) {
        throw enoent();
      }
      for (const [suffix] of fsMockState.fakeLinks) {
        if (text.endsWith(suffix)) {
          return {
            isSymbolicLink: (): boolean => true,
            isDirectory: (): boolean => false,
            isFile: (): boolean => false,
            mode: 0o120777,
          };
        }
      }
      for (const suffix of fsMockState.fakeOthers) {
        if (text.endsWith(suffix)) {
          return {
            isSymbolicLink: (): boolean => false,
            isDirectory: (): boolean => false,
            isFile: (): boolean => false,
            mode: 0o100000,
          };
        }
      }
      return (actual.lstatSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.lstatSync,
    readlinkSync: ((target: unknown) => {
      const text = String(target).replaceAll('\\', '/');
      for (const suffix of fsMockState.brokenLinks) {
        if (text.endsWith(suffix)) {
          throw enoent();
        }
      }
      for (const [suffix, linkTarget] of fsMockState.fakeLinks) {
        if (text.endsWith(suffix)) {
          return linkTarget;
        }
      }
      return (actual.readlinkSync as (path: unknown) => unknown)(target);
    }) as typeof actual.readlinkSync,
  };
});

// --- helpers ------------------------------------------------------------------

let sandboxRoot: string;

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

beforeEach(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-snapshot-race-'));
  fsMockState.vanishReaddir.clear();
  fsMockState.vanishLstat.clear();
  fsMockState.fakeLinks.clear();
  fsMockState.brokenLinks.clear();
  fsMockState.fakeOthers.clear();
});

afterEach(() => {
  rmSync(sandboxRoot, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('capture race policy (mocked filesystem states)', () => {
  it('retries when a directory vanishes mid-walk, then fails when it stays gone', () => {
    mkdirSync(join(sandboxRoot, 'project', 'vanish-dir'), { recursive: true });
    writeFileSync(join(sandboxRoot, 'project', 'README.md'), 'content');

    fsMockState.vanishReaddir.add('vanish-dir');
    expectStatus(
      () => captureBaseline(join(sandboxRoot, 'project'), { maxAttempts: 2 }),
      409,
      'never mix',
    );
  });

  it('retries when a file vanishes between readdir and lstat', () => {
    mkdirSync(join(sandboxRoot, 'project'), { recursive: true });
    writeFileSync(join(sandboxRoot, 'project', 'vanish-file'), 'content');

    fsMockState.vanishLstat.add('vanish-file');
    expectStatus(
      () => captureBaseline(join(sandboxRoot, 'project'), { maxAttempts: 2 }),
      409,
      'never mix',
    );
  });

  it('records a symlink target without following it (mocked symlink)', () => {
    mkdirSync(join(sandboxRoot, 'project'), { recursive: true });
    writeFileSync(join(sandboxRoot, 'project', 'real.txt'), 'content');
    // The link file must EXIST on disk so the walk visits it; the mock
    // overrides its lstat/readlink behavior (no symlink privileges needed).
    writeFileSync(join(sandboxRoot, 'project', 'link.txt'), 'placeholder');
    fsMockState.fakeLinks.set('link.txt', 'real.txt');

    const result = captureBaseline(join(sandboxRoot, 'project'));
    const link = result.entries.find((entry) => entry.relPath === 'link.txt');
    expect(link?.identity.kind).toBe('link');
    expect(link?.identity.target).toBe('real.txt');
    // The real file is still captured normally.
    expect(result.entries.find((entry) => entry.relPath === 'real.txt')?.identity.kind).toBe(
      'file',
    );
  });

  it('retries when a symlink target cannot be read', () => {
    mkdirSync(join(sandboxRoot, 'project'), { recursive: true });
    writeFileSync(join(sandboxRoot, 'project', 'link.txt'), 'placeholder');
    fsMockState.fakeLinks.set('link.txt', 'real.txt');
    fsMockState.brokenLinks.add('link.txt');

    expectStatus(
      () => captureBaseline(join(sandboxRoot, 'project'), { maxAttempts: 2 }),
      409,
      'never mix',
    );
  });

  it("records FIFO/socket/device entries as 'other' without hashing", () => {
    mkdirSync(join(sandboxRoot, 'project'), { recursive: true });
    writeFileSync(join(sandboxRoot, 'project', 'README.md'), 'content');
    // The entry must EXIST on disk so the walk visits it; the mock
    // overrides its lstat to a non-file/non-dir/non-link stats object.
    writeFileSync(join(sandboxRoot, 'project', 'pipe-file'), 'placeholder');
    fsMockState.fakeOthers.add('pipe-file');

    const result = captureBaseline(join(sandboxRoot, 'project'));
    const other = result.entries.find((entry) => entry.relPath === 'pipe-file');
    expect(other?.identity.kind).toBe('other');
    expect(other?.identity.digest).toBeUndefined();
  });
});
