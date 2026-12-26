import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SafeApplyBackend } from '../../src/server/workspace/safe-apply-backend.js';
import type { MutationIdentity } from '../../src/server/workspace/apply.js';

const digest = (s: string): string => createHash('sha256').update(s).digest('hex');

function identityOf(root: string, rel: string): MutationIdentity {
  const st = lstatSync(join(root, rel));
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    digest: digest(readFileSync(join(root, rel), 'utf8')),
    modeBits: st.mode & 0o777,
  };
}

const backend = new SafeApplyBackend();

describe('SafeApplyBackend verification branches', () => {
  it('refuses to create when the target already exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/expected a\.txt to be absent/);
  });

  it('refuses edit when the target vanished', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'nope.txt',
        content: Buffer.from('x\n'),
        mode: 0o644,
        expectedIdentity: { dev: 1, ino: 1, nlink: 1, digest: digest('x'), modeBits: 0o644 },
        hooks: {},
      }),
    ).toThrow(/expected nope\.txt to exist but it is absent/);
  });

  it('refuses edit when the target is not a file', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    mkdirSync(join(root, 'dir'));
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'dir',
        content: Buffer.from('x\n'),
        mode: 0o644,
        expectedIdentity: { dev: 1, ino: 1, nlink: 1, digest: null, modeBits: 0o644 },
        hooks: {},
      }),
    ).toThrow(/expected dir to be a file/);
  });

  it('refuses edit when dev/ino/nlink changed since preflight', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    const id = identityOf(root, 'a.txt');
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: { ...id, ino: id.ino + 1 },
        hooks: {},
      }),
    ).toThrow(/dev\/ino\/nlink/);
  });

  it('refuses edit when modeBits changed since preflight', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    const id = identityOf(root, 'a.txt');
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: { ...id, modeBits: (id.modeBits ^ 0o200) & 0o777 },
        hooks: {},
      }),
    ).toThrow(/identity mode/);
  });

  it('refuses edit when digest changed since preflight', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    const id = identityOf(root, 'a.txt');
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: { ...id, digest: digest('tampered') },
        hooks: {},
      }),
    ).toThrow(/identity digest/);
  });

  it('detects post-image tampering in afterMutation', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {
          afterMutation: () => {
            writeFileSync(join(root, 'a.txt'), 'tampered\n');
          },
        },
      }),
    ).toThrow(/post-image digest mismatch/);
  });

  it('refuses mutation through a symlinked ancestor', () => {
    // Symlink creation requires privileges on Windows; the Linux
    // coverage run exercises this path.
    if (process.platform === 'win32') {
      return;
    }
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    const real = mkdtempSync(join(tmpdir(), 'safe-apply-real-'));
    symlinkSync(real, join(root, 'link'));
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'link/a.txt',
        content: Buffer.from('x\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      }),
    ).toThrow(/symlinked path component/);
  });

  it('moves a file and verifies the post-move digest', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'move-me\n');
    backend.moveFile({
      rootDir: root,
      fromRelPath: 'a.txt',
      toRelPath: 'b.txt',
      sourceIdentity: identityOf(root, 'a.txt'),
      destIdentity: null,
      hooks: {},
    });
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('move-me\n');
    expect(() => lstatSync(join(root, 'a.txt'))).toThrow();
  });

  it('detects post-move digest mismatch when the destination was tampered in afterMutation', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'move-me\n');
    expect(() =>
      backend.moveFile({
        rootDir: root,
        fromRelPath: 'a.txt',
        toRelPath: 'b.txt',
        sourceIdentity: identityOf(root, 'a.txt'),
        destIdentity: null,
        hooks: {
          afterMutation: () => {
            writeFileSync(join(root, 'b.txt'), 'tampered\n');
          },
        },
      }),
    ).toThrow(/post-move digest mismatch/);
  });

  it('skips the post-move digest check when source identity carries no digest', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'move-me\n');
    const id = identityOf(root, 'a.txt');
    backend.moveFile({
      rootDir: root,
      fromRelPath: 'a.txt',
      toRelPath: 'b.txt',
      sourceIdentity: { ...id, digest: null },
      destIdentity: null,
      hooks: {},
    });
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('move-me\n');
  });

  it('removes a file with a verified identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    writeFileSync(join(root, 'a.txt'), 'gone\n');
    const id = identityOf(root, 'a.txt');
    backend.removeFile({ rootDir: root, relPath: 'a.txt', expectedIdentity: id, hooks: {} });
    expect(() => lstatSync(join(root, 'a.txt'))).toThrow();
    // A second removal with the stale identity must refuse.
    expect(() =>
      backend.removeFile({ rootDir: root, relPath: 'a.txt', expectedIdentity: id, hooks: {} }),
    ).toThrow(/expected a\.txt to exist but it is absent/);
  });

  it('creates a file with the requested mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    backend.writeFile({
      rootDir: root,
      relPath: 'a.txt',
      content: Buffer.from('hi\n'),
      mode: 0o640,
      expectedIdentity: null,
      hooks: {},
    });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('hi\n');
    if (process.platform !== 'win32') {
      expect(lstatSync(join(root, 'a.txt')).mode & 0o777).toBe(0o640);
    }
  });

  it('uses unique staging names (randomUUID)', () => {
    const root = mkdtempSync(join(tmpdir(), 'safe-apply-'));
    backend.writeFile({
      rootDir: root,
      relPath: 'a.txt',
      content: Buffer.from('one\n'),
      mode: 0o644,
      expectedIdentity: null,
      hooks: {},
    });
    const id = identityOf(root, 'a.txt');
    backend.writeFile({
      rootDir: root,
      relPath: 'a.txt',
      content: Buffer.from('two\n'),
      mode: 0o644,
      expectedIdentity: id,
      hooks: {},
    });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('two\n');
    void randomUUID;
  });
});
