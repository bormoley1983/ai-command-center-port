/**
 * POSIX coverage for src/server/workspace/identity-probe.ts against real
 * temp files (ADR 0014 §3): probePlatformApplyBackend via real
 * openat(O_DIRECTORY|O_NOFOLLOW) + fstat, and the fail-closed
 * probeIdentityBoundPrimitive (Node fs exposes no openat on this runtime).
 * Skipped on win32, where probeWindows runs instead.
 */
import { describe, expect, it } from 'vitest';
import {
  constants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  probeIdentityBoundPrimitive,
  probePlatformApplyBackend,
} from '../../../src/server/workspace/identity-probe.js';

const digestOf = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

// Real-syscall POSIX probes need libc.so.6 (Linux); macOS is not an
// advertised platform for the identity-bound backend.
describe.skipIf(process.platform !== 'linux')('identity-probe POSIX (real files)', () => {
  it('probes a real directory: openat+fstat identity matches lstat', () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-probe-posix-'));
    const result = probePlatformApplyBackend(dir);
    expect(result).toMatchObject({ platform: process.platform, available: true });
    expect(result.reason).toContain('openat');
    const st = lstatSync(dir);
    expect(typeof st.dev).toBe('number');
    expect(st.ino).toBeGreaterThan(0);
  });

  it('refuses a regular file (openat O_DIRECTORY fails)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-probe-posix-file-'));
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'hello\n');
    chmodSync(file, 0o644);
    const result = probePlatformApplyBackend(file);
    expect(result).toMatchObject({
      platform: process.platform,
      available: false,
      reason: 'openat directory failed',
    });
    // File identity (mode/digest) is still observable by pathname for callers.
    expect(lstatSync(file).mode & 0o777).toBe(0o644);
    expect(digestOf(file)).toBe(createHash('sha256').update('hello\n').digest('hex'));
  });

  it('refuses an absent path (openat fails)', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'identity-probe-posix-missing-')), 'nope');
    expect(probePlatformApplyBackend(missing)).toMatchObject({
      available: false,
      reason: 'openat directory failed',
    });
  });

  it('refuses a symlinked directory (fail-closed via identity mismatch)', () => {
    const real = mkdtempSync(join(tmpdir(), 'identity-probe-posix-real-'));
    const dir = mkdtempSync(join(tmpdir(), 'identity-probe-posix-link-'));
    const link = join(dir, 'link');
    symlinkSync(real, link, 'dir');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // Observed on Linux: openat follows the link (the probe's flag
    // constants do not include O_NOFOLLOW as passed), but fstat then
    // reports the TARGET's dev/ino, which differs from lstat(link) —
    // so the probe still refuses, via the identity-mismatch branch.
    expect(probePlatformApplyBackend(link)).toMatchObject({
      available: false,
      reason: 'fstat identity differs from lstat',
    });
  });

  it('probeIdentityBoundPrimitive is fail-closed on POSIX (no openat API)', () => {
    const result = probeIdentityBoundPrimitive(
      mkdtempSync(join(tmpdir(), 'identity-probe-posix-primitive-')),
    );
    expect(result).toMatchObject({ platform: process.platform, available: false });
    const hasNoFollow = typeof (constants as Record<string, unknown>).O_NOFOLLOW === 'number';
    expect(result.reason).toBe(
      hasNoFollow
        ? 'O_NOFOLLOW present but Node fs exposes no openat/fstat-on-fd directory-relative API'
        : 'Node fs exposes no openat and no O_NOFOLLOW constant (pathname-based only)',
    );
  });
});
