/**
 * POSIX error-path coverage for src/server/workspace/posix-apply-backend.ts
 * against real temp files: preflight identity guards, absent roots and
 * ancestors, move destination guards, and hook failures. The happy paths
 * and exchange-swap cases are covered by
 * tests/integration/f6-adr0014-platform-backends.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PosixApplyBackend } from '../../../src/server/workspace/posix-apply-backend.js';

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
const root = () => mkdtempSync(join(tmpdir(), 'posix-apply-posix-'));
const backend = () => new PosixApplyBackend();

// Real-file POSIX backend tests need libc.so.6 + renameat2 (Linux only);
// macOS is not an advertised platform for the identity-bound backend.
describe.skipIf(process.platform !== 'linux')(
  'PosixApplyBackend POSIX error paths (real files)',
  () => {
    it('refuses an absent root directory', () => {
      expect(() =>
        backend().writeFile({
          rootDir: join(tmpdir(), 'posix-apply-no-such-root'),
          relPath: 'a.txt',
          content: Buffer.from('x'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow(/openat root directory failed/);
    });

    it('refuses a missing ancestor and a file used as an ancestor', () => {
      const r = root();
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'no/sub/a.txt',
          content: Buffer.from('x'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow(/openat ancestor no failed/);
      writeFileSync(join(r, 'f'), 'x');
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'f/a.txt',
          content: Buffer.from('x'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow(/openat ancestor f failed/);
    });

    it('creates in a subdirectory and refuses create-when-present / edit-when-absent', () => {
      const r = root();
      mkdirSync(join(r, 'sub'));
      backend().writeFile({
        rootDir: r,
        relPath: 'sub/a.txt',
        content: Buffer.from('one\n'),
        mode: 0o600,
        expectedIdentity: null,
        hooks: {},
      });
      expect(readFileSync(join(r, 'sub/a.txt'), 'utf8')).toBe('one\n');
      expect(lstatSync(join(r, 'sub/a.txt')).mode & 0o777).toBe(0o600);
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'sub/a.txt',
          content: Buffer.from('two\n'),
          mode: 0o600,
          expectedIdentity: null,
          hooks: {},
        }),
      ).toThrow(/to be absent but it exists/);
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'sub/missing.txt',
          content: Buffer.from('two\n'),
          mode: 0o600,
          expectedIdentity: identityOf(join(r, 'sub/a.txt')),
          hooks: {},
        }),
      ).toThrow(/to exist but it is absent/);
    });

    it('refuses a preflight identity mismatch (mode) and a digest change', () => {
      const r = root();
      const p = join(r, 'a.txt');
      writeFileSync(p, 'old\n');
      const wrongMode = { ...identityOf(p), modeBits: 0o777 };
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: wrongMode,
          hooks: {},
        }),
      ).toThrow(/identity .*mode changed/);
      writeFileSync(p, 'changed\n');
      const stale = { ...identityOf(p), digest: digest('old\n') };
      expect(() =>
        backend().removeFile({ rootDir: r, relPath: 'a.txt', expectedIdentity: stale, hooks: {} }),
      ).toThrow(/digest changed/);
    });

    it('refuses remove of an absent target and beforeMutation failure leaves the pre-image intact', () => {
      const r = root();
      expect(() =>
        backend().removeFile({
          rootDir: r,
          relPath: 'missing.txt',
          expectedIdentity: { dev: 1, ino: 1, nlink: 1, digest: null, modeBits: 0o644 },
          hooks: {},
        }),
      ).toThrow(/to exist but it is absent/);
      const p = join(r, 'a.txt');
      writeFileSync(p, 'keep\n');
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(p),
          hooks: {
            beforeMutation: () => {
              throw new Error('injected beforeMutation');
            },
          },
        }),
      ).toThrow(/injected beforeMutation/);
      expect(readFileSync(p, 'utf8')).toBe('keep\n');
      expect(readdirSync(r)).toEqual(['a.txt']);
      expect(() =>
        backend().removeFile({
          rootDir: r,
          relPath: 'a.txt',
          expectedIdentity: identityOf(p),
          hooks: {
            beforeMutation: () => {
              throw new Error('injected remove beforeMutation');
            },
          },
        }),
      ).toThrow(/injected remove beforeMutation/);
      expect(readFileSync(p, 'utf8')).toBe('keep\n');
    });

    it('afterMutation failure on a create keeps the committed post-image', () => {
      const r = root();
      expect(() =>
        backend().writeFile({
          rootDir: r,
          relPath: 'a.txt',
          content: Buffer.from('done\n'),
          mode: 0o644,
          expectedIdentity: null,
          hooks: {
            afterMutation: () => {
              throw new Error('injected afterMutation');
            },
          },
        }),
      ).toThrow(/injected afterMutation/);
      expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('done\n');
    });

    it('move guards: absent source, present destination for null destIdentity, absent destination for a given destIdentity', () => {
      const r = root();
      const a = join(r, 'a.txt');
      const b = join(r, 'b.txt');
      writeFileSync(a, 'A\n');
      writeFileSync(b, 'B\n');
      expect(() =>
        backend().moveFile({
          rootDir: r,
          fromRelPath: 'missing.txt',
          toRelPath: 'c.txt',
          sourceIdentity: identityOf(a),
          destIdentity: null,
          hooks: {},
        }),
      ).toThrow(/move source missing\.txt absent/);
      expect(() =>
        backend().moveFile({
          rootDir: r,
          fromRelPath: 'a.txt',
          toRelPath: 'b.txt',
          sourceIdentity: identityOf(a),
          destIdentity: null,
          hooks: {},
        }),
      ).toThrow(/move destination b\.txt must be absent/);
      expect(() =>
        backend().moveFile({
          rootDir: r,
          fromRelPath: 'a.txt',
          toRelPath: 'c.txt',
          sourceIdentity: identityOf(a),
          destIdentity: identityOf(b),
          hooks: {},
        }),
      ).toThrow(/move destination c\.txt absent/);
      expect(() =>
        backend().moveFile({
          rootDir: r,
          fromRelPath: 'a.txt',
          toRelPath: 'b.txt',
          sourceIdentity: { ...identityOf(a), modeBits: 0o777 },
          destIdentity: identityOf(b),
          hooks: {},
        }),
      ).toThrow(/identity .*mode changed/);
      expect(readFileSync(a, 'utf8')).toBe('A\n');
      expect(readFileSync(b, 'utf8')).toBe('B\n');
    });

    it('moves to an absent destination in a subdirectory and refuses beforeMutation failure', () => {
      const r = root();
      mkdirSync(join(r, 'sub'));
      const a = join(r, 'a.txt');
      writeFileSync(a, 'move me\n');
      expect(() =>
        backend().moveFile({
          rootDir: r,
          fromRelPath: 'a.txt',
          toRelPath: 'sub/b.txt',
          sourceIdentity: identityOf(a),
          destIdentity: null,
          hooks: {
            beforeMutation: () => {
              throw new Error('injected move beforeMutation');
            },
          },
        }),
      ).toThrow(/injected move beforeMutation/);
      expect(readFileSync(a, 'utf8')).toBe('move me\n');
      backend().moveFile({
        rootDir: r,
        fromRelPath: 'a.txt',
        toRelPath: 'sub/b.txt',
        sourceIdentity: identityOf(a),
        destIdentity: null,
        hooks: {},
      });
      expect(readFileSync(join(r, 'sub/b.txt'), 'utf8')).toBe('move me\n');
      expect(() => lstatSync(a)).toThrow();
    });

    it('removes a nested target', () => {
      const r = root();
      mkdirSync(join(r, 'sub'));
      const p = join(r, 'sub/a.txt');
      writeFileSync(p, 'gone\n');
      backend().removeFile({
        rootDir: r,
        relPath: 'sub/a.txt',
        expectedIdentity: identityOf(p),
        hooks: {},
      });
      expect(() => lstatSync(p)).toThrow();
    });
  },
);
