/**
 * ADR 0014 §3 proof fixtures for the identity-bound primitive probe.
 * Windows: handle identity (CreateFileW + GetFileInformationByHandle)
 * must match lstat and survive a pathname swap while the handle is
 * open. POSIX: probe must report unavailable (no openat/O_NOFOLLOW).
 * Production stays fail-closed (getApplyBackend() === null) because
 * rename-over/unlink are still pathname syscalls.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import {
  lstatSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probeIdentityBoundPrimitive,
  WindowsHandleIdentity,
} from '../../src/server/workspace/identity-probe.js';
import { SafeApplyBackend } from '../../src/server/workspace/safe-apply-backend.js';
import { getApplyBackend } from '../../src/server/workspace/apply.js';

const require = createRequire(import.meta.url);
const identityOf = (p: string) => {
  const st = lstatSync(p);
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    digest: undefined,
    mode: st.mode & 0o7777,
  } as any;
};

describe('ADR 0014 identity-bound primitive probe', () => {
  it('Windows: handle identity matches lstat and survives pathname swap', () => {
    if (process.platform !== 'win32') {
      expect(probeIdentityBoundPrimitive(tmpdir()).available).toBe(false);
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'adr0014-'));
    const result = probeIdentityBoundPrimitive(dir);
    expect(result.available, result.reason).toBe(true);
    expect(result.handleIdentity).toMatchObject({
      dev: lstatSync(dir).dev,
      ino: lstatSync(dir).ino,
      nlink: lstatSync(dir).nlink,
    });
    // While the handle is open, rename-over is refused (EPERM) and the
    // handle still reports the original identity — the open handle pins
    // the file object, not the pathname.
    const target = join(dir, 'a.txt');
    writeFileSync(target, 'original\n');
    const hi = new WindowsHandleIdentity(require('koffi'), dir);
    const before = hi.openAndVerify(target);
    writeFileSync(join(dir, 'swap.txt'), 'swapped\n');
    expect(() => renameSync(join(dir, 'swap.txt'), target)).toThrow();
    expect(hi.openAndVerify(target)).toEqual(before);
    hi.close();
    // After close, a swap lands and a fresh handle reports the new identity.
    renameSync(join(dir, 'swap.txt'), target);
    const hi2 = new WindowsHandleIdentity(require('koffi'), dir);
    expect(hi2.openAndVerify(target)).not.toEqual(before);
    expect(lstatSync(target).ino).not.toBe(before.ino);
    hi2.close();
  });

  it('Windows: refuses a reparse point through the handle', () => {
    if (process.platform !== 'win32') {
      return;
    }
    const real = mkdtempSync(join(tmpdir(), 'adr0014-real-'));
    const dir = mkdtempSync(join(tmpdir(), 'adr0014-link-'));
    symlinkSync(real, join(dir, 'link'), 'junction');
    const hi = new WindowsHandleIdentity(require('koffi'), dir);
    expect(() => hi.openAndVerify(join(dir, 'link'))).toThrow(/reparse/);
    hi.close();
  });

  it('race window: SafeApplyBackend verify-then-hook swap is NOT bound to the rename', () => {
    // beforeMutation runs AFTER verifyExpected; swapping the target there
    // still lets rename-over replace the swapped file — proving the
    // pathname primitive is not identity-bound (ADR 0014 §3(1) unmet).
    const dir = mkdtempSync(join(tmpdir(), 'adr0014-race-'));
    const target = join(dir, 'a.txt');
    writeFileSync(target, 'old\n');
    const expected = identityOf(target);
    const hooks: any = {
      beforeMutation: () => {
        writeFileSync(join(dir, 'swap.txt'), 'attacker\n');
        renameSync(join(dir, 'swap.txt'), target);
      },
    };
    new SafeApplyBackend().writeFile({
      rootDir: dir,
      relPath: 'a.txt',
      content: Buffer.from('new\n'),
      mode: 0o644,
      expectedIdentity: expected,
      hooks,
    });
    expect(readFileSync(target, 'utf8')).toBe('new\n'); // swapped file was silently replaced
  });

  it('beforeMutation failure leaves the pre-image intact (no unlink window for writes)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adr0014-fail-'));
    const target = join(dir, 'a.txt');
    writeFileSync(target, 'old\n');
    const hooks: any = {
      beforeMutation: () => {
        throw new Error('injected beforeMutation failure');
      },
    };
    expect(() =>
      new SafeApplyBackend().writeFile({
        rootDir: dir,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: identityOf(target),
        hooks,
      }),
    ).toThrow(/injected/);
    expect(readFileSync(target, 'utf8')).toBe('old\n');
    expect(existsSync(join(dir, '.f6-temp-'))).toBe(false);
  });

  it('production apply stays fail-closed', () => {
    expect(getApplyBackend()).toBeNull();
  });
});
