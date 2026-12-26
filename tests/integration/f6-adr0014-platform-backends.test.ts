/**
 * ADR 0014 §3 platform identity-bound backend fixtures. Runs on
 * Windows (WindowsApplyBackend) and Linux/WSL (PosixApplyBackend).
 * Covers create/edit/delete/move with exact post-image bytes and
 * mode, no-unlink-window under beforeMutation/afterMutation failure,
 * identity refusal on tamper, and the workspace-scoped probe.
 * Production stays fail-closed (getApplyBackend() === null) until
 * macOS evidence exists and independent review passes.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { umask } from 'node:process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PosixApplyBackend } from '../../src/server/workspace/posix-apply-backend.js';
import { WindowsApplyBackend } from '../../src/server/workspace/windows-apply-backend.js';
import { probePlatformApplyBackend } from '../../src/server/workspace/identity-probe.js';
import { getApplyBackend } from '../../src/server/workspace/apply.js';

const digest = (c: string | Buffer) => createHash('sha256').update(c).digest('hex');
const identityOf = (p: string) => {
  const st = lstatSync(p);
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    digest: digest(readFileSync(p)),
    modeBits: st.mode & 0o7777,
  } as any;
};
const backend = () =>
  process.platform === 'win32' ? new WindowsApplyBackend() : new PosixApplyBackend();

// Linux-only POSIX backend: PosixApplyBackend loads libc.so.6 and uses
// renameat2, which are Linux-specific. macOS is not an advertised
// platform for the identity-bound backend; probePlatformApplyBackend
// fails closed there and production getApplyBackend() returns null.
// This suite therefore runs only on the two proven platforms.
describe.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
  'ADR 0014 platform identity-bound backends',
  () => {
    it('workspace-scoped probe reports the platform primitive', () => {
      const dir = mkdtempSync(join(tmpdir(), 'adr0014-probe-'));
      const result = probePlatformApplyBackend(dir);
      expect(result.available, result.reason).toBe(true);
    });

    it('edits with exact post-image bytes and mode, create only when absent', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'old\n');
      const b = backend();
      b.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: identityOf(join(root, 'a.txt')),
        hooks: {},
      });
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('new\n');
      if (process.platform !== 'win32') {
        expect(lstatSync(join(root, 'a.txt')).mode & 0o777).toBe(0o644);
      }
      b.writeFile({
        rootDir: root,
        relPath: 'n.txt',
        content: Buffer.from('fresh\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      });
      expect(readFileSync(join(root, 'n.txt'), 'utf8')).toBe('fresh\n');
      expect(() =>
        b.writeFile({
          rootDir: root,
          relPath: 'n.txt',
          content: Buffer.from('again\n'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow();
    });

    it('refuses edit when digest changed since preflight', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'old\n');
      const expected = identityOf(join(root, 'a.txt'));
      writeFileSync(join(root, 'a.txt'), 'tampered\n');
      expect(() =>
        backend().writeFile({
          rootDir: root,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: expected,
          hooks: {},
        }),
      ).toThrow(/digest|identity/);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('tampered\n');
    });

    it('deletes only the verified identity', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'gone\n');
      const expected = identityOf(join(root, 'a.txt'));
      backend().removeFile({
        rootDir: root,
        relPath: 'a.txt',
        expectedIdentity: expected,
        hooks: {},
      });
      expect(existsSync(join(root, 'a.txt'))).toBe(false);
    });

    it('moves across directories and refuses a present destination when destIdentity is null', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      mkdirSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'a.txt'), 'move-me\n');
      writeFileSync(join(root, 'sub', 'b.txt'), 'occupant\n');
      const b = backend();
      expect(() =>
        b.moveFile({
          rootDir: root,
          fromRelPath: 'a.txt',
          toRelPath: 'sub/b.txt',
          sourceIdentity: identityOf(join(root, 'a.txt')),
          destIdentity: null,
          hooks: {},
        }),
      ).toThrow();
      b.moveFile({
        rootDir: root,
        fromRelPath: 'a.txt',
        toRelPath: 'sub/moved.txt',
        sourceIdentity: identityOf(join(root, 'a.txt')),
        destIdentity: null,
        hooks: {},
      });
      expect(existsSync(join(root, 'a.txt'))).toBe(false);
      expect(readFileSync(join(root, 'sub', 'moved.txt'), 'utf8')).toBe('move-me\n');
    });

    it('beforeMutation failure leaves pre-image intact; afterMutation failure keeps verified post-image', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'old\n');
      const b = backend();
      expect(() =>
        b.writeFile({
          rootDir: root,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'a.txt')),
          hooks: {
            beforeMutation: () => {
              throw new Error('injected before');
            },
          },
        }),
      ).toThrow(/injected before/);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('old\n');
      expect(() =>
        b.writeFile({
          rootDir: root,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'a.txt')),
          hooks: {
            afterMutation: () => {
              throw new Error('injected after');
            },
          },
        }),
      ).toThrow(/injected after/);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('new\n'); // rename landed; post-image verified
    });

    it('POSIX: refuses a symlinked ancestor and symlinked target (O_NOFOLLOW)', () => {
      if (process.platform === 'win32') {
        return;
      }
      const real = mkdtempSync(join(tmpdir(), 'adr0014-real-'));
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(real, 'victim.txt'), 'keep\n');
      symlinkSync(real, join(root, 'link'));
      expect(() =>
        backend().removeFile({
          rootDir: root,
          relPath: 'link/victim.txt',
          expectedIdentity: identityOf(join(real, 'victim.txt')),
          hooks: {},
        }),
      ).toThrow();
      expect(existsSync(join(real, 'victim.txt'))).toBe(true);
    });

    it('beforeMutation inode swap: edit never destroys the substituted target', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'old\n');
      const expected = identityOf(join(root, 'a.txt'));
      writeFileSync(join(root, 'attacker.txt'), 'attacker\n');
      const swap = () => renameSync(join(root, 'attacker.txt'), join(root, 'a.txt'));
      expect(() =>
        backend().writeFile({
          rootDir: root,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: expected,
          hooks: { beforeMutation: swap },
        }),
      ).toThrow();
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('attacker\n');
    });

    it('beforeMutation swap: delete never destroys the substituted target', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'gone\n');
      const expected = identityOf(join(root, 'a.txt'));
      writeFileSync(join(root, 'attacker.txt'), 'attacker\n');
      if (process.platform === 'win32') {
        // The verified handle stays open across the hook; rename-over is
        // refused, so the hook itself throws and the target is preserved.
        expect(() =>
          backend().removeFile({
            rootDir: root,
            relPath: 'a.txt',
            expectedIdentity: expected,
            hooks: {
              beforeMutation: () => renameSync(join(root, 'attacker.txt'), join(root, 'a.txt')),
            },
          }),
        ).toThrow();
        expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('gone\n');
      } else {
        expect(() =>
          backend().removeFile({
            rootDir: root,
            relPath: 'a.txt',
            expectedIdentity: expected,
            hooks: {
              beforeMutation: () => renameSync(join(root, 'attacker.txt'), join(root, 'a.txt')),
            },
          }),
        ).toThrow();
        expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('attacker\n');
        expect(existsSync(join(root, 'a.txt'))).toBe(true);
      }
    });

    it('beforeMutation in-place tamper: move detects changed source and leaves both paths intact', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      mkdirSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'a.txt'), 'move-me\n');
      writeFileSync(join(root, 'sub', 'b.txt'), 'occupant\n');
      const srcId = identityOf(join(root, 'a.txt'));
      const dstId = identityOf(join(root, 'sub', 'b.txt'));
      expect(() =>
        backend().moveFile({
          rootDir: root,
          fromRelPath: 'a.txt',
          toRelPath: 'sub/b.txt',
          sourceIdentity: srcId,
          destIdentity: dstId,
          hooks: { beforeMutation: () => writeFileSync(join(root, 'a.txt'), 'tampered\n') },
        }),
      ).toThrow();
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('tampered\n');
      expect(readFileSync(join(root, 'sub', 'b.txt'), 'utf8')).toBe('occupant\n');
    });

    it('move over an existing destination with destIdentity succeeds and preserves contents correctly', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      writeFileSync(join(root, 'a.txt'), 'move-me\n');
      writeFileSync(join(root, 'b.txt'), 'occupant\n');
      backend().moveFile({
        rootDir: root,
        fromRelPath: 'a.txt',
        toRelPath: 'b.txt',
        sourceIdentity: identityOf(join(root, 'a.txt')),
        destIdentity: identityOf(join(root, 'b.txt')),
        hooks: {},
      });
      expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('move-me\n');
      expect(existsSync(join(root, 'a.txt'))).toBe(false);
    });

    it('exact post-image mode: POSIX fchmod under restrictive umask; Windows readonly attribute', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      const b = backend();
      if (process.platform === 'win32') {
        b.writeFile({
          rootDir: root,
          relPath: 'ro.txt',
          content: Buffer.from('ro\n'),
          mode: 0o444,
          expectedIdentity: null,
          hooks: {},
        });
        expect(lstatSync(join(root, 'ro.txt')).mode & 0o222).toBe(0);
        b.writeFile({
          rootDir: root,
          relPath: 'rw.txt',
          content: Buffer.from('rw\n'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        });
        expect(lstatSync(join(root, 'rw.txt')).mode & 0o222).not.toBe(0);
        b.writeFile({
          rootDir: root,
          relPath: 'ro.txt',
          content: Buffer.from('ro2\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'ro.txt')),
          hooks: {},
        });
        expect(lstatSync(join(root, 'ro.txt')).mode & 0o222).not.toBe(0);
      } else {
        const prev = umask(0o077);
        try {
          b.writeFile({
            rootDir: root,
            relPath: 'c.txt',
            content: Buffer.from('c\n'),
            mode: 0o644,
            expectedIdentity: null,
            hooks: {},
          });
          expect(lstatSync(join(root, 'c.txt')).mode & 0o777).toBe(0o644);
          b.writeFile({
            rootDir: root,
            relPath: 'c.txt',
            content: Buffer.from('c2\n'),
            mode: 0o600,
            expectedIdentity: identityOf(join(root, 'c.txt')),
            hooks: {},
          });
          expect(lstatSync(join(root, 'c.txt')).mode & 0o777).toBe(0o600);
        } finally {
          umask(prev);
        }
      }
    });

    it('pre-rename failure (create onto existing directory) leaves no orphaned staging artifacts', () => {
      const root = mkdtempSync(join(tmpdir(), 'adr0014-be-'));
      mkdirSync(join(root, 'adir'));
      expect(() =>
        backend().writeFile({
          rootDir: root,
          relPath: 'adir',
          content: Buffer.from('x\n'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow();
      expect(readdirSync(root).filter((n) => n.startsWith('.f6-'))).toEqual([]);
    });

    it('production apply stays fail-closed until all advertised platforms are proven', () => {
      expect(getApplyBackend()).toBeNull();
    });
  },
);
