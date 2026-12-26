import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  verifyNodeReplIdentity,
  parseTreeSnapshotEvidence,
  parseTreeSnapshotPids,
} from '../../src/server/provider/cli/codex.js';

describe('verifyNodeReplIdentity branch gaps 3', () => {
  it('accepts absent entry and a real bundled runtime inside trusted tree', () => {
    expect(verifyNodeReplIdentity(undefined, '/x/codex')).toBeNull();
    expect(verifyNodeReplIdentity(null, '/x/codex')).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'repl-'));
    const repl = join(dir, process.platform === 'win32' ? 'node_repl.exe' : 'node_repl');
    writeFileSync(repl, '');
    const trusted = join(dir, 'codex');
    expect(verifyNodeReplIdentity({ command: repl, args: [] }, trusted)).toBeNull();
    expect(verifyNodeReplIdentity({ command: repl }, trusted)).toBeNull();
  });
  it('rejects missing/non-string/empty command and bad args', () => {
    expect(verifyNodeReplIdentity({}, '/x/codex')).toMatch(/does not declare a command/);
    expect(verifyNodeReplIdentity({ command: 42 }, '/x/codex')).toMatch(
      /does not declare a command/,
    );
    expect(verifyNodeReplIdentity({ command: '' }, '/x/codex')).toMatch(
      /does not declare a command/,
    );
    expect(verifyNodeReplIdentity({ command: '/x/node_repl', args: 'x' }, '/x/codex')).toMatch(
      /launch arguments/,
    );
    expect(verifyNodeReplIdentity({ command: '/x/node_repl', args: ['--x'] }, '/x/codex')).toMatch(
      /launch arguments/,
    );
  });
  it('rejects wrong basename, relative, missing, and non-canonicalizable commands', () => {
    expect(verifyNodeReplIdentity({ command: '/x/other' }, '/x/codex')).toMatch(/not the bundled/);
    expect(
      verifyNodeReplIdentity(
        { command: process.platform === 'win32' ? 'node_repl.exe' : 'node_repl' },
        '/x/codex',
      ),
    ).toMatch(/not an absolute path/);
    expect(
      verifyNodeReplIdentity(
        {
          command: join(
            tmpdir(),
            process.platform === 'win32'
              ? 'definitely-missing-node_repl.exe'
              : 'definitely-missing-node_repl',
          ),
        },
        '/x/codex',
      ),
    ).toMatch(/does not resolve to a real file/);
    // Real file, but trusted binary's parent does not exist: realpathSync(trusted/..) throws.
    const dir = mkdtempSync(join(tmpdir(), 'repl2-'));
    const repl = join(dir, process.platform === 'win32' ? 'node_repl.exe' : 'node_repl');
    writeFileSync(repl, '');
    expect(
      verifyNodeReplIdentity({ command: repl }, join(tmpdir(), 'no-such-parent-xyz', 'codex')),
    ).toMatch(/cannot be canonicalized/);
  });
  it('rejects a real runtime outside trusted tree and accepts Store package path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repl3-'));
    const repl = join(dir, process.platform === 'win32' ? 'node_repl.exe' : 'node_repl');
    writeFileSync(repl, '');
    const trustedDir = join(dir, 'trusted');
    mkdirSync(trustedDir, { recursive: true });
    expect(verifyNodeReplIdentity({ command: repl }, join(trustedDir, 'codex'))).toMatch(
      /outside the trusted/,
    );
    const pkg = join(dir, 'WindowsApps', 'openai.codex_1.0.0_x64__abc', 'app', 'resources');
    mkdirSync(pkg, { recursive: true });
    const storeRepl = join(pkg, process.platform === 'win32' ? 'node_repl.exe' : 'node_repl');
    writeFileSync(storeRepl, '');
    expect(verifyNodeReplIdentity({ command: storeRepl }, join(trustedDir, 'codex'))).toBeNull();
  });
});

describe('parseTreeSnapshotEvidence branch gaps 3', () => {
  it('handles missing root line, root line, junk lines, and absent root pid', () => {
    expect(parseTreeSnapshotEvidence('1\n2\n', 1)).toEqual({
      pids: [1, 2],
      rootCreationDate: undefined,
    });
    expect(parseTreeSnapshotEvidence('root:2026-01-01T00:00:00Z\n1\njunk\n2\n-3\n0\n', 1)).toEqual({
      pids: [1, 2],
      rootCreationDate: '2026-01-01T00:00:00Z',
    });
    expect(parseTreeSnapshotEvidence('root:2026-01-01\n2\n3\n', 1)).toBeNull();
    expect(parseTreeSnapshotPids('root:x\n5\n', 5)).toEqual([5]);
    expect(parseTreeSnapshotPids('5\n', 9)).toBeNull();
  });
});
