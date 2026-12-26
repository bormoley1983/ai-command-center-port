import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyNodeReplIdentity } from '../../src/server/provider/cli/codex.js';

const exe = process.platform === 'win32' ? 'node_repl.exe' : 'node_repl';

describe('verifyNodeReplIdentity coverage', () => {
  it('accepts a real node_repl inside the trusted binary tree', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-id-')));
    const bin = join(root, 'codex' + (process.platform === 'win32' ? '.exe' : ''));
    const repl = join(root, exe);
    writeFileSync(bin, '');
    writeFileSync(repl, '');
    expect(verifyNodeReplIdentity({ command: repl }, bin)).toBeNull();
  });
  it('refuses a real node_repl outside the trusted tree', () => {
    const trusted = realpathSync(mkdtempSync(join(tmpdir(), 'codex-trusted-')));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'codex-outside-')));
    const bin = join(trusted, 'codex');
    const repl = join(outside, exe);
    writeFileSync(bin, '');
    writeFileSync(repl, '');
    expect(verifyNodeReplIdentity({ command: repl }, bin)).toMatch(/outside the trusted/);
  });
  it('refuses when the trusted binary cannot be canonicalized', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-nocanon-')));
    const repl = join(root, exe);
    writeFileSync(repl, '');
    expect(verifyNodeReplIdentity({ command: repl }, join(root, 'missing', 'codex'))).toMatch(
      /cannot be canonicalized/,
    );
  });
  it('covers missing/relative/non-executable/args guards', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-guards-')));
    const bin = join(root, 'codex');
    writeFileSync(bin, '');
    expect(verifyNodeReplIdentity(undefined, bin)).toBeNull();
    expect(verifyNodeReplIdentity({}, bin)).toMatch(/does not declare a command/);
    expect(verifyNodeReplIdentity({ command: join(root, exe), args: ['--x'] }, bin)).toMatch(
      /launch arguments/,
    );
    expect(verifyNodeReplIdentity({ command: 'relative' + exe }, bin)).toMatch(
      /not the bundled|not an absolute/,
    );
    expect(verifyNodeReplIdentity({ command: join(root, exe) }, bin)).toMatch(
      /does not resolve to a real file/,
    );
  });
});
