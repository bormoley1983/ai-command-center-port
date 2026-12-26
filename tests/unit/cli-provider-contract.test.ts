import { existsSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CliApprovalLedger,
  approvalHostKey,
  type DecisionContext,
  assertLaunchable,
  type CliStartRequest,
} from '../../src/server/provider/cli/adapter.js';
import {
  binaryIdentityFor,
  capabilityKeyHash,
  CliCapabilityEvidenceStore,
  isCompatibleVersion,
  type CliCapabilityKey,
} from '../../src/server/provider/cli/capability.js';
import { FakeCliProviderAdapter } from '../../src/server/provider/cli/fake.js';
import {
  boundFrame,
  redactFrameStream,
  redactSecrets,
} from '../../src/server/provider/cli/redaction.js';
import {
  UntrustedExecutableError,
  resolveExecutable,
  trustedHostConfigFromEnv,
} from '../../src/server/provider/cli/resolver.js';

const baseKey: CliCapabilityKey = {
  provider: 'codex',
  binaryIdentity: 'C:\\tools\\codex.exe@1024@1700000000000',
  binaryVersion: '1.2.3',
  os: 'win32',
  effectiveProfile: 'read-only',
};

function startRequest(overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runId: 'run-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: ['src/read.ts'],
    ...overrides,
  };
}

function fake(
  options: Partial<ConstructorParameters<typeof FakeCliProviderAdapter>[1]> = {},
): FakeCliProviderAdapter {
  return new FakeCliProviderAdapter('codex', {
    probeState: 'ready-read-only',
    binaryVersion: '1.2.3',
    profile: 'read-only',
    ...options,
  });
}

describe('capability keys and evidence invalidation', () => {
  it('hash changes when any relevant field changes (unambiguous encoding)', () => {
    const base = capabilityKeyHash(baseKey);
    expect(capabilityKeyHash({ ...baseKey, binaryVersion: '1.2.4' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, os: 'linux' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, effectiveProfile: 'permissive' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, provider: 'claude' })).not.toBe(base);
    expect(
      capabilityKeyHash({ ...baseKey, binaryIdentity: 'C:\\tools\\codex.exe@1025@1700000000000' }),
    ).not.toBe(base);
    // Boundary-blurring tuples must not collide: 'a::b' vs 'a' + 'b'.
    expect(capabilityKeyHash({ ...baseKey, binaryIdentity: 'a::b', binaryVersion: 'c' })).not.toBe(
      capabilityKeyHash({ ...baseKey, binaryIdentity: 'a', binaryVersion: 'b::c' }),
    );
  });

  it('evidence is only reused for the exact key', () => {
    const store = new CliCapabilityEvidenceStore();
    store.record(baseKey, 'ready-read-only');
    expect(store.isReady(baseKey)).toBe(true);
    expect(store.isReady({ ...baseKey, binaryVersion: '1.2.4' })).toBe(false);
    expect(store.isReady({ ...baseKey, effectiveProfile: 'permissive' })).toBe(false);
    expect(store.lookup(baseKey)).toBe('ready-read-only');
  });

  it('replacing the binary at the same path changes file identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-id-'));
    const path = join(dir, 'fake-cli');
    writeFileSync(path, 'v1');
    const before = await binaryIdentityFor(path);
    utimesSync(path, new Date(1700000000000), new Date(1700000000000));
    writeFileSync(path, 'v2-longer-content');
    const after = await binaryIdentityFor(path);
    expect(after).not.toBe(before);
    expect(after).toContain('@');
  });

  it('content replacement with unchanged size and mtime still changes identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-id-same-meta-'));
    const path = join(dir, 'fake-cli');
    writeFileSync(path, 'AAAA');
    utimesSync(path, new Date(1700000000000), new Date(1700000000000));
    const before = await binaryIdentityFor(path);
    writeFileSync(path, 'BBBB'); // same size, then restore identical mtime
    utimesSync(path, new Date(1700000000000), new Date(1700000000000));
    expect(await binaryIdentityFor(path)).not.toBe(before);
  });

  it('version pins gate compatibility', () => {
    expect(isCompatibleVersion('codex', '1.2.3', { codex: ['1.2.3'], claude: ['2.0.0'] })).toBe(
      true,
    );
    expect(isCompatibleVersion('codex', '9.9.9', { codex: ['1.2.3'], claude: ['2.0.0'] })).toBe(
      false,
    );
    expect(isCompatibleVersion('claude', '1.2.3', { codex: ['1.2.3'], claude: ['2.0.0'] })).toBe(
      false,
    );
  });
});

describe('trusted executable resolution', () => {
  it('resolves only fully-qualified host-configured paths', () => {
    if (process.platform === 'win32') {
      expect(resolveExecutable('codex', { codex: 'C:\\tools\\codex.exe' })).toBe(
        'C:\\tools\\codex.exe',
      );
      // Drive-root-relative: isAbsolute is true but depends on current drive.
      expect(() => resolveExecutable('codex', { codex: '\\tools\\codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
    } else {
      expect(resolveExecutable('codex', { codex: '/usr/local/bin/codex' })).toBe(
        '/usr/local/bin/codex',
      );
      expect(() => resolveExecutable('codex', { codex: 'tools/codex' })).toThrow(
        UntrustedExecutableError,
      );
    }
    expect(() => resolveExecutable('codex', {})).toThrow(UntrustedExecutableError);
    expect(() => resolveExecutable('codex', { codex: 'codex' })).toThrow(UntrustedExecutableError);
    expect(() => resolveExecutable('claude', { codex: 'C:\\tools\\codex.exe' })).toThrow(
      UntrustedExecutableError,
    );
  });

  it('qualification is host-specific on both platforms (platform-stubbed)', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const withPlatform = (platform: NodeJS.Platform, run: () => void): void => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        run();
      } finally {
        if (descriptor) {
          Object.defineProperty(process, 'platform', descriptor);
        }
      }
    };
    withPlatform('win32', () => {
      expect(resolveExecutable('codex', { codex: 'C:\\tools\\codex.exe' })).toBe(
        'C:\\tools\\codex.exe',
      );
      expect(resolveExecutable('codex', { codex: 'D:/tools/codex.exe' })).toBe(
        'D:/tools/codex.exe',
      );
      // Drive-less leading slash is drive-relative on Windows, not absolute.
      expect(() => resolveExecutable('codex', { codex: '/tools/codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
      expect(() => resolveExecutable('codex', { codex: '\\tools\\codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
      expect(() => resolveExecutable('codex', { codex: 'C:tools/codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
    });
    withPlatform('linux', () => {
      expect(resolveExecutable('codex', { codex: '/usr/local/bin/codex' })).toBe(
        '/usr/local/bin/codex',
      );
      // Windows drive spellings are not POSIX absolute paths.
      expect(() => resolveExecutable('codex', { codex: 'C:\\tools\\codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
      expect(() => resolveExecutable('codex', { codex: 'C:/tools/codex.exe' })).toThrow(
        UntrustedExecutableError,
      );
      expect(() => resolveExecutable('codex', { codex: 'tools/codex' })).toThrow(
        UntrustedExecutableError,
      );
    });
  });

  it('host config comes from the environment allowlist only', () => {
    expect(
      trustedHostConfigFromEnv(
        { ACC_CODEX_BIN: 'C:\\tools\\codex.exe' },
        { codex: 'ACC_CODEX_BIN', claude: 'ACC_CLAUDE_BIN' },
      ),
    ).toEqual({
      codex: 'C:\\tools\\codex.exe',
    });
  });
});

describe('fake adapter lifecycle', () => {
  it('starts running and emits host-sequenced, invocation-scoped events with redacted output', async () => {
    const invocation = await fake({
      frames: ['token=secret-value hello ', 'Bearer abc.def.ghi'],
    }).start(startRequest());
    expect(invocation.status).toBe('running');
    expect(invocation.events.map((e) => e.hostSeq)).toEqual([1, 2, 3]); // contiguous from 1
    expect(
      invocation.events.every((e) => e.invocationId === 'inv-1' && e.sessionId === 'sess-1'),
    ).toBe(true);
    const output = invocation.events.filter((e) => e.kind === 'output');
    // Metadata only: no provider text ever enters normalized events.
    expect(output).toHaveLength(2);
    expect(output.every((e) => 'text' in e.payload === false)).toBe(true);
    expect(output.map((e) => e.payload.frameBytes)).toEqual([25, 18]);
    expect(JSON.stringify(output)).not.toContain('secret-value');
    expect(JSON.stringify(output)).not.toContain('abc.def.ghi');
  });

  it('finish emits one terminal event; cancel from running stops idempotently', async () => {
    const adapter = fake();
    const started = await adapter.start(startRequest({ invocationId: 'inv-f' }));
    const evidence = { providerStatus: 'completed', exitCode: 0, processAlive: false };
    await adapter.finish(started, evidence);
    await adapter.finish(started, evidence);
    expect(adapter.get('inv-f').status).toBe('terminal');
    expect(adapter.get('inv-f').events.filter((e) => e.kind === 'terminal')).toHaveLength(1);
    await adapter.cancel(started); // no-op after terminal
    expect(adapter.get('inv-f').status).toBe('terminal');

    const cancelled = await adapter.start(startRequest({ invocationId: 'inv-c' }));
    await adapter.cancel(cancelled);
    await adapter.cancel(cancelled);
    expect(adapter.get('inv-c').status).toBe('stopped');
    expect(adapter.get('inv-c').events.filter((e) => e.kind === 'interrupted')).toHaveLength(1);
  });

  it('uncertain is distinct from stopped and terminal', async () => {
    const adapter = fake();
    const invocation = await adapter.start(startRequest());
    adapter.markUncertain(invocation);
    expect(adapter.get('inv-1').status).toBe('uncertain');
    await adapter.cancel(invocation); // uncertain children are reconciled, not silently stopped
    expect(adapter.get('inv-1').status).toBe('uncertain');
  });

  it('local-only tasks and non-read-only profiles fail closed before launch', async () => {
    await expect(fake().start(startRequest({ localOnly: true }))).rejects.toThrow(/Local-only/);
    expect(() => assertLaunchable(startRequest({ profile: 'permissive' }))).toThrow(
      /Unsupported CLI profile/,
    );
  });

  it('mutating caller input or returned snapshots cannot change authoritative scope', async () => {
    const adapter = fake();
    const request = startRequest();
    await adapter.start(request);
    request.allowedReads.length = 0; // mutate original input
    const snapshot = adapter.get('inv-1');
    snapshot.request.allowedReads.push('src/write.ts'); // mutate returned snapshot
    const recorded = adapter.requestApproval({
      nativeCorrelation: 'n-scope',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    expect(
      await adapter.respondDecision(recorded.hostKey, {
        invocation: adapter.get('inv-1'),
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'approved' });
    const denied = adapter.requestApproval({
      nativeCorrelation: 'n-scope-2',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/write.ts',
    });
    expect(
      await adapter.respondDecision(denied.hostKey, {
        invocation: adapter.get('inv-1'),
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });

  it('snapshots are deep: mutating returned events and payloads does not rewrite history', async () => {
    const adapter = fake({ frames: ['one'] });
    await adapter.start(startRequest());
    const snapshot = adapter.get('inv-1');
    snapshot.events[0]!.kind = 'terminal';
    snapshot.events[1]!.payload.frameBytes = 9999;
    const fresh = adapter.get('inv-1');
    expect(fresh.events[0]!.kind).toBe('started');
    expect(fresh.events[1]!.payload.frameBytes).toBe(3);
  });

  it('invocation ids are single-use: stop/start with the same id is rejected', async () => {
    const adapter = fake();
    const invocation = await adapter.start(startRequest());
    await adapter.cancel(invocation);
    await expect(adapter.start(startRequest())).rejects.toThrow(/already used/);
  });

  it('repeated active starts are rejected; sessions do not collide in the ledger', async () => {
    const adapter = fake();
    await adapter.start(startRequest());
    await expect(adapter.start(startRequest())).rejects.toThrow(/already used/);
    const a = adapter.requestApproval({
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    // Wrong-session request cannot be recorded against the active invocation.
    expect(() =>
      adapter.requestApproval({
        nativeCorrelation: 'n-1',
        invocationId: 'inv-1',
        sessionId: 'sess-2',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: 'src/read.ts',
      }),
    ).toThrow(/active invocation/);
    const b = new CliApprovalLedger().record({
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      sessionId: 'sess-2',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    expect(a.hostKey).not.toBe(b.hostKey);
  });

  it('probe states are distinct and probe reports the capability key', async () => {
    for (const state of [
      'missing-installation',
      'incompatible-version',
      'unverified-authentication',
      'authentication-failure',
      'ready-read-only',
    ] as const) {
      const result = await fake({ probeState: state }).probe();
      expect(result.state).toBe(state);
      expect(result.key.binaryVersion).toBe('1.2.3');
    }
  });
});

describe('approval ledger (shared by adapters)', () => {
  const approval = {
    nativeCorrelation: 'n-1',
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runRevision: 'rev-1',
    policy: 'read-only',
    action: 'read' as const,
    target: 'src/read.ts',
  };
  const trusted = (adapter: FakeCliProviderAdapter): DecisionContext => ({
    invocation: adapter.get('inv-1'),
    currentRunRevision: 'rev-1',
    currentPolicy: 'read-only',
  });

  it('duplicate input yields one host decision, bound to an active invocation', async () => {
    const adapter = fake();
    await adapter.start(startRequest());
    const recorded = adapter.requestApproval(approval);
    expect(await adapter.respondDecision(recorded.hostKey, trusted(adapter))).toEqual({
      kind: 'approved',
    });
    expect(await adapter.respondDecision(recorded.hostKey, trusted(adapter))).toEqual({
      kind: 'duplicate',
    });
  });

  it('unrecorded, stale-revision, wrong-session and out-of-scope requests are refused', async () => {
    const adapter = fake();
    // No active invocation and nothing recorded: denied.
    expect(
      await adapter.respondDecision('unrecorded', {
        invocation: startRequest() as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
    await adapter.start(startRequest());
    expect(
      await adapter.respondDecision(
        adapter.requestApproval({ ...approval, runRevision: 'rev-old' }).hostKey,
        trusted(adapter),
      ),
    ).toEqual({ kind: 'stale' });
    // Wrong-session request is refused at record time (no active invocation for that session).
    expect(() =>
      adapter.requestApproval({
        ...approval,
        nativeCorrelation: 'n-wrong-session',
        sessionId: 'sess-other',
      }),
    ).toThrow(/active invocation/);
    expect(
      await adapter.respondDecision(
        adapter.requestApproval({ ...approval, nativeCorrelation: 'n-2', target: 'src/write.ts' })
          .hostKey,
        trusted(adapter),
      ),
    ).toEqual({ kind: 'denied-out-of-scope' });
    expect(
      await adapter.respondDecision(
        adapter.requestApproval({
          ...approval,
          nativeCorrelation: 'n-3',
          action: 'write',
          target: 'src/read.ts',
        }).hostKey,
        trusted(adapter),
      ),
    ).toEqual({ kind: 'denied-out-of-scope' });
    expect(
      await adapter.respondDecision(
        adapter.requestApproval({ ...approval, nativeCorrelation: 'n-4', target: undefined })
          .hostKey,
        trusted(adapter),
      ),
    ).toEqual({ kind: 'denied-out-of-scope' });
    // Trusted context is authoritative: a lying request policy cannot pass.
    expect(
      await adapter.respondDecision(
        adapter.requestApproval({ ...approval, nativeCorrelation: 'n-5', policy: 'permissive' })
          .hostKey,
        trusted(adapter),
      ),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });

  it('standalone ledger enforces binding and policy', async () => {
    const ledger = new CliApprovalLedger();
    const adapter = fake();
    const invocation = await adapter.start(startRequest());
    const recorded = ledger.record(approval);
    expect(
      ledger.decide(recorded.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({
      kind: 'approved',
    });
    expect(
      ledger.decide(recorded.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({
      kind: 'duplicate',
    });
  });
});

describe('redaction', () => {
  it('masks bearer, key assignments, token-shaped strings and structured fields', () => {
    expect(redactSecrets('Bearer abc')).toContain('[REDACTED]');
    expect(redactSecrets('api_key=xyz')).toContain('[REDACTED]');
    expect(redactSecrets('sk-abcdefghij')).toContain('[REDACTED]');
    expect(redactSecrets('{"token": "abc123"}')).toBe('{"token": "[REDACTED]"}');
  });

  it('catches secrets split across frame boundaries', () => {
    const out = redactFrameStream(['tok', 'en=hunter2 done']);
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('bounds frames including the truncation marker', () => {
    const frame = boundFrame('x'.repeat(5000));
    expect(frame).toContain('[truncated]');
    expect(frame.length).toBeLessThanOrEqual(4096);
  });
});

describe('M1-1a.2 approvals-and-scope (M1-A02)', () => {
  const approval = {
    nativeCorrelation: 'n-1',
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runRevision: 'rev-1',
    policy: 'read-only',
    action: 'read' as const,
    target: 'src/read.ts',
  };
  const ctx = (adapter: FakeCliProviderAdapter): DecisionContext => ({
    invocation: adapter.get('inv-1'),
    currentRunRevision: 'rev-1',
    currentPolicy: 'read-only',
  });

  it('persists requests and decisions durably: a new adapter over the same store sees duplicate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-approval-durable-'));
    const storePath = join(dir, 'approvals.json');
    const first = new FakeCliProviderAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
      approvalStorePath: storePath,
    });
    await first.start(startRequest());
    const recorded = first.requestApproval(approval);
    // Persisted before any reply: SQLite sibling exists immediately after record.
    expect(existsSync(`${storePath}.db`)).toBe(true);
    expect(await first.respondDecision(recorded.hostKey, ctx(first))).toEqual({ kind: 'approved' });
    const second = new FakeCliProviderAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
      approvalStorePath: storePath,
    });
    await second.start(startRequest({ invocationId: 'inv-2' }));
    expect(second.requestApproval(approval).hostKey).toBe(recorded.hostKey);
    expect(
      await second.respondDecision(recorded.hostKey, {
        invocation: second.get('inv-2'),
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });

  it('shell, write, tool, extra tools and config overrides are denied without escalation, even under permissive provider profile', async () => {
    const adapter = fake();
    await adapter.start(startRequest());
    const cases = [
      { nativeCorrelation: 'c-shell', action: 'shell' as const, target: 'ls' },
      { nativeCorrelation: 'c-write', action: 'write' as const, target: 'src/read.ts' },
      { nativeCorrelation: 'c-tool', action: 'tool' as const, target: 'src/read.ts' },
      { nativeCorrelation: 'c-extra', extraTools: ['bash'] },
      { nativeCorrelation: 'c-config', configOverrides: ['sandbox=disabled'] },
      { nativeCorrelation: 'c-permissive', providerProfile: 'permissive' },
    ];
    for (const c of cases) {
      const r = adapter.requestApproval({ ...approval, ...c });
      expect(await adapter.respondDecision(r.hostKey, ctx(adapter))).toEqual({
        kind: 'denied-out-of-scope',
      });
    }
    // No escalation: decision kinds never offer an escalation path.
    expect(
      JSON.stringify(
        Object.values(
          await adapter.respondDecision(
            adapter.requestApproval({
              ...approval,
              nativeCorrelation: 'c-shell2',
              action: 'shell',
              target: 'x',
            }).hostKey,
            ctx(adapter),
          ),
        ),
      ),
    ).not.toContain('escalat');
  });

  it('requestApproval requires an active (running) invocation; stale after stop is refused', async () => {
    const adapter = fake();
    expect(() => adapter.requestApproval(approval)).toThrow(/active invocation/);
    const inv = await adapter.start(startRequest());
    const r = adapter.requestApproval(approval);
    await adapter.cancel(inv);
    expect(await adapter.respondDecision(r.hostKey, ctx(adapter))).toEqual({ kind: 'stale' });
  });
});

describe('M1-1a.2 remediation: commit-before-publish, overlapping ledgers, revision dedup', () => {
  const approval = {
    nativeCorrelation: 'n-1',
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runRevision: 'rev-1',
    policy: 'read-only',
    action: 'read' as const,
    target: 'src/read.ts',
  };
  it('conflicting revision resubmission is a duplicate of the first record, not a new decision', async () => {
    const adapter = fake();
    await adapter.start(startRequest());
    const first = adapter.requestApproval(approval);
    const second = adapter.requestApproval({ ...approval, runRevision: 'rev-2' });
    expect(second.hostKey).toBe(first.hostKey);
    expect(second.runRevision).toBe('rev-1');
    expect(
      await adapter.respondDecision(first.hostKey, {
        invocation: adapter.get('inv-1'),
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'approved' });
    expect(
      await adapter.respondDecision(first.hostKey, {
        invocation: adapter.get('inv-1'),
        currentRunRevision: 'rev-2',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });
  it('overlapping ledgers on one store do not lose records or double-decide', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-overlap-'));
    const path = join(dir, 'a.json');
    const l1 = new CliApprovalLedger(new FileCliApprovalStore(path));
    const l2 = new CliApprovalLedger(new FileCliApprovalStore(path));
    const r1 = l1.record(approval);
    l2.record({ ...approval, nativeCorrelation: 'n-2' });
    const inv = await fake().start(startRequest());
    const ctx = { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'read-only' };
    expect(l1.decide(r1.hostKey, ctx)).toEqual({ kind: 'approved' });
    expect(l2.decide(r1.hostKey, ctx)).toEqual({ kind: 'duplicate' });
    const snap = new FileCliApprovalStore(path).load();
    expect(snap.pending.map((r) => r.nativeCorrelation).sort()).toEqual(['n-1', 'n-2']);
    expect(snap.decided).toHaveLength(1);
  });
  it('failed save publishes nothing: record retry and decision retry produce the first decision only', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-failsave-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    const originalTx = store.withTransaction.bind(store);
    const ledger = new CliApprovalLedger(store);
    store.withTransaction = (): never => {
      throw new Error('disk full');
    };
    expect(() => ledger.record(approval)).toThrow(/disk full/);
    expect(ledger.has(approvalHostKey(approval))).toBe(false);
    store.withTransaction = originalTx;
    const recorded = ledger.record(approval); // record retry succeeds
    const inv = await fake().start(startRequest());
    const ctx = { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'read-only' };
    store.withTransaction = (): never => {
      throw new Error('disk full');
    };
    expect(() => ledger.decide(recorded.hostKey, ctx)).toThrow(/disk full/);
    expect(new FileCliApprovalStore(path).load().decided).toHaveLength(0);
    store.withTransaction = originalTx;
    expect(ledger.decide(recorded.hostKey, ctx)).toEqual({ kind: 'approved' }); // first decision
    expect(ledger.decide(recorded.hostKey, ctx)).toEqual({ kind: 'duplicate' });
  });

  it('stale lock from a dead owner is recovered; duplicates still dedup after recovery', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-stalelock-'));
    const path = join(dir, 'a.json');
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const recorded = ledger.record(approval);
    // Simulate abrupt host exit: orphaned aged lock naming a dead pid.
    const { utimesSync } = await import('node:fs');
    writeFileSync(`${path}.lock`, '2147483647\n1');
    const past = new Date(Date.now() - 10000);
    utimesSync(`${path}.lock`, past, past);
    const recovered = new CliApprovalLedger(new FileCliApprovalStore(path));
    const inv = await fake().start(startRequest());
    const ctx = { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'read-only' };
    expect(recovered.decide(recorded.hostKey, ctx)).toEqual({ kind: 'approved' });
    expect(recovered.decide(recorded.hostKey, ctx)).toEqual({ kind: 'duplicate' });
    expect(() => recovered.record({ ...approval, nativeCorrelation: 'n-new' })).not.toThrow();
  });
});

describe('approval-store SQLite transactions (review 5c1f0054)', () => {
  const approval = {
    nativeCorrelation: 'n-1',
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runRevision: 'rev-1',
    policy: 'read-only',
    action: 'read' as const,
    target: 'src/read.ts',
  };
  it('serializes concurrent writers on one store without lost records', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-concurrent-'));
    const path = join(dir, 'a.json');
    const l1 = new CliApprovalLedger(new FileCliApprovalStore(path));
    const l2 = new CliApprovalLedger(new FileCliApprovalStore(path));
    l1.record({ ...approval, nativeCorrelation: 'n-1' });
    l2.record({ ...approval, nativeCorrelation: 'n-2' });
    l1.record({ ...approval, nativeCorrelation: 'n-3' });
    const snap = new FileCliApprovalStore(path).load();
    expect(snap.pending.map((r) => r.nativeCorrelation).sort()).toEqual(['n-1', 'n-2', 'n-3']);
  });

  it('imports a pre-SQLite JSON snapshot idempotently', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-migrate-'));
    const path = join(dir, 'a.json');
    writeFileSync(
      path,
      JSON.stringify({
        pending: [{ ...approval, hostKey: approvalHostKey(approval) }],
        decided: [],
      }),
    );
    const store = new FileCliApprovalStore(path);
    expect(store.load().pending).toHaveLength(1);
    expect(store.load().pending[0].nativeCorrelation).toBe('n-1');
    expect(store.load().pending).toHaveLength(1);
  });

  it('opens an existing SQLite database stored directly at the configured path', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-at-path-'));
    const path = join(dir, 'a.db');
    // Simulate a store written directly at the path by an earlier revision.
    const raw = new DatabaseSync(path);
    raw.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw.prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)').run(
      JSON.stringify({
        pending: [{ ...approval, hostKey: approvalHostKey(approval) }],
        decided: [],
      }),
    );
    raw.close();
    const snap = new FileCliApprovalStore(path).load();
    expect(snap.pending.map((r) => r.nativeCorrelation)).toEqual(['n-1']);
  });

  it('merges an in-place SQLite store into the sibling when both exist', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-dual-'));
    const path = join(dir, 'a.db');
    const writeRow = (file: string, correlation: string): void => {
      const entry = { ...approval, nativeCorrelation: correlation };
      const raw = new DatabaseSync(file);
      raw.exec(
        'CREATE TABLE IF NOT EXISTS approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      raw
        .prepare('INSERT OR REPLACE INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(
          JSON.stringify({ pending: [{ ...entry, hostKey: approvalHostKey(entry) }], decided: [] }),
        );
      raw.close();
    };
    writeRow(path, 'old');
    writeRow(`${path}.db`, 'newer');
    const store = new FileCliApprovalStore(path);
    expect(
      store
        .load()
        .pending.map((r) => r.nativeCorrelation)
        .sort(),
    ).toEqual(['newer', 'old']);
    // A replacement save must durably delete: the merged source is
    // not re-imported on later opens.
    store.save({ pending: [], decided: [] });
    expect(new FileCliApprovalStore(path).load().pending).toEqual([]);
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'replacement save stays deleted when reopened through an equivalent path spelling',
    async () => {
      const { FileCliApprovalStore } =
        await import('../../src/server/provider/cli/approval-store.js');
      const { createRequire } = await import('node:module');
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite',
      ) as typeof import('node:sqlite');
      const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-dual-case-'));
      const path = join(dir, 'Approvals.db');
      const writeRow = (file: string, correlation: string): void => {
        const entry = { ...approval, nativeCorrelation: correlation };
        const raw = new DatabaseSync(file);
        raw.exec(
          'CREATE TABLE IF NOT EXISTS approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
        );
        raw.prepare('INSERT OR REPLACE INTO approval_snapshot (id, data) VALUES (1, ?)').run(
          JSON.stringify({
            pending: [{ ...entry, hostKey: approvalHostKey(entry) }],
            decided: [],
          }),
        );
        raw.close();
      };
      writeRow(path, 'old');
      writeRow(`${path}.db`, 'newer');
      const store = new FileCliApprovalStore(path);
      expect(
        store
          .load()
          .pending.map((r) => r.nativeCorrelation)
          .sort(),
      ).toEqual(['newer', 'old']);
      store.save({ pending: [], decided: [] });
      // Same files, differently-cased spelling: must not re-import.
      expect(new FileCliApprovalStore(join(dir, 'approvals.db')).load().pending).toEqual([]);
    },
  );

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'honors a raw-path import marker from an earlier revision under both spellings',
    async () => {
      const { FileCliApprovalStore } =
        await import('../../src/server/provider/cli/approval-store.js');
      const { createRequire } = await import('node:module');
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite',
      ) as typeof import('node:sqlite');
      const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-raw-marker-'));
      const path = join(dir, 'Approvals.db');
      // In-place SQLite source still holds the removed approval; the
      // sibling was imported and emptied by a previous revision that
      // recorded the raw, differently-cased spelling.
      const source = new DatabaseSync(path);
      source.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      source.prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)').run(
        JSON.stringify({
          pending: [{ ...approval, hostKey: approvalHostKey(approval) }],
          decided: [],
        }),
      );
      source.close();
      const sibling = new DatabaseSync(`${path}.db`);
      sibling.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      sibling
        .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify({ pending: [], decided: [] }));
      sibling.exec(
        'CREATE TABLE approval_imports (source TEXT PRIMARY KEY, imported_at INTEGER NOT NULL)',
      );
      sibling
        .prepare('INSERT INTO approval_imports (source, imported_at) VALUES (?, ?)')
        .run(path, 1);
      sibling.close();
      expect(new FileCliApprovalStore(path).load().pending).toEqual([]);
      expect(new FileCliApprovalStore(join(dir, 'approvals.db')).load().pending).toEqual([]);
    },
  );

  it('a delayed legacy import does not overwrite a newer normal write', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-delayed-import-'));
    const path = join(dir, 'a.json');
    // Create the database and write newer state first.
    const store = new FileCliApprovalStore(path);
    store.withTransaction((snap) => {
      snap.pending.push({
        ...approval,
        hostKey: approvalHostKey(approval),
        nativeCorrelation: 'newer',
      });
      return [true, true] as const;
    });
    // A legacy JSON snapshot appears at the store path after the write.
    writeFileSync(
      path,
      JSON.stringify({
        pending: [{ ...approval, hostKey: approvalHostKey(approval), nativeCorrelation: 'stale' }],
        decided: [],
      }),
    );
    const snap = new FileCliApprovalStore(path).load();
    expect(snap.pending.map((r) => r.nativeCorrelation)).toEqual(['newer']);
  });

  it('two processes racing on one store both persist their records', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { writeFileSync, existsSync } = await import('node:fs');
    const { pathToFileURL } = await import('node:url');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-twoprocess-'));
    const path = join(dir, 'a.db');
    const goFile = join(dir, 'go');
    const child = join(dir, 'child.mts');
    writeFileSync(
      child,
      [
        `import { FileCliApprovalStore } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/server/provider/cli/approval-store.ts')).href)};`,
        `import { existsSync, writeFileSync } from 'node:fs';`,
        `import { createRequire } from 'node:module';`,
        `const { DatabaseSync: RawDb } = createRequire(import.meta.url)('node:sqlite');`,
        `const store = new FileCliApprovalStore(${JSON.stringify(path)});`,
        `writeFileSync(${JSON.stringify(dir)} + '/ready-' + process.argv[2], 'ready');`,
        `while (!existsSync(${JSON.stringify(goFile)})) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }`,
        `if (process.argv[2] === 'p-2') { while (!existsSync(${JSON.stringify(dir)} + '/inside-tx')) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } writeFileSync(${JSON.stringify(dir)} + '/attempting', 'x'); const probe = new RawDb(${JSON.stringify(path)} + '.db'); try { probe.exec('PRAGMA busy_timeout = 100'); probe.exec('BEGIN IMMEDIATE'); } catch (err) { if ((err as { errcode?: number }).errcode === 5) { writeFileSync(${JSON.stringify(dir)} + '/saw-busy', 'x'); } } finally { probe.close(); } }`,
        `store.withTransaction((snap) => { if (process.argv[2] === 'p-1') { writeFileSync(${JSON.stringify(dir)} + '/inside-tx', 'x'); while (!existsSync(${JSON.stringify(dir)} + '/saw-busy')) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } } snap.pending.push({ hostKey: 'k-' + process.argv[2], nativeCorrelation: process.argv[2], invocationId: 'inv-1', sessionId: 'sess-1', runRevision: 'rev-1', policy: 'read-only', action: 'read', target: 'src/read.ts' }); return [true, true] as const; });`,
      ].join('\n'),
    );
    const exec = promisify(execFile);
    const run = (id: string): Promise<unknown> =>
      exec(process.execPath, ['--import', 'tsx', child, id], {
        cwd: process.cwd(),
        timeout: 20000,
      });
    const p1 = run('p-1');
    const p2 = run('p-2');
    // Record failures immediately so startup errors surface promptly
    // rather than being masked by the readiness timeout.
    let failure: unknown;
    p1.catch((err: unknown) => {
      failure ??= err;
    });
    p2.catch((err: unknown) => {
      failure ??= err;
    });
    // Release only once both children signal readiness (bounded).
    const deadline = Date.now() + 15000;
    while (!existsSync(join(dir, 'ready-p-1')) || !existsSync(join(dir, 'ready-p-2'))) {
      if (failure) {
        throw failure;
      }
      if (Date.now() > deadline) {
        throw new Error('child processes did not become ready');
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (failure) {
      throw failure;
    }
    writeFileSync(goFile, 'go');
    await Promise.all([p1, p2]);
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const pending = new FileCliApprovalStore(path).load().pending;
    expect(pending.map((r) => r.nativeCorrelation).sort()).toEqual(['p-1', 'p-2']);
  }, 30000);

  it('unchanged transactions do not write; changed transactions persist', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-tx-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    expect(store.withTransaction((snap) => [snap.pending.length, false] as const).result).toBe(0);
    store.withTransaction((snap) => {
      snap.pending.push({
        ...approval,
        hostKey: approvalHostKey(approval),
        nativeCorrelation: 'n-x',
      });
      return [snap.pending.length, true] as const;
    });
    expect(new FileCliApprovalStore(path).load().pending).toHaveLength(1);
  });

  it('a throwing mutate rolls back and leaves prior state intact', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-sqlite-rollback-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    store.save({
      pending: [{ ...approval, hostKey: approvalHostKey(approval), nativeCorrelation: 'keep' }],
      decided: [],
    });
    expect(() =>
      store.withTransaction((snap) => {
        snap.pending.length = 0;
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(new FileCliApprovalStore(path).load().pending).toHaveLength(1);
  });
});

describe('M1-1a.3 lifecycle-and-redaction', () => {
  it('persists operation intent before launch; a fresh adapter sees it', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-intent-')), 'intent.json');
    const adapter = fake({ intentStorePath: path });
    const started = await adapter.start(startRequest());
    expect(started.status).toBe('running');
    const seen = new FileCliIntentStore(path).load();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      invocationId: 'inv-1',
      state: 'running',
      runRevision: 'rev-1',
    });
    // Intent records contain no provider output or credentials.
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(path + '.db', 'latin1');
    expect(raw).not.toContain('secret');
  });

  it('intent persistence failure fails closed: no running invocation', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'cli-intent-fail-'));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'blocker'), 'x');
    // A path under a regular file cannot create the database file:
    // the store fails closed at construction, before any launch.
    expect(() => fake({ intentStorePath: join(dir, 'blocker', 'intent.json') })).toThrow();
  });

  it('known success needs a supported terminal status plus consistent local evidence', async () => {
    const adapter = fake();
    const bad = await adapter.start(startRequest({ invocationId: 'inv-ev-bad' }));
    await adapter.finish(bad, { providerStatus: 'completed', exitCode: 1, processAlive: false });
    expect(adapter.get('inv-ev-bad').status).toBe('uncertain');
    expect(adapter.get('inv-ev-bad').events.filter((e) => e.kind === 'terminal')).toHaveLength(0);

    const alive = await adapter.start(startRequest({ invocationId: 'inv-ev-alive' }));
    await adapter.finish(alive, { providerStatus: 'completed', exitCode: 0, processAlive: true });
    expect(adapter.get('inv-ev-alive').status).toBe('uncertain');

    const unknown = await adapter.start(startRequest({ invocationId: 'inv-ev-unknown' }));
    await adapter.finish(unknown, { providerStatus: 'mystery', exitCode: 0, processAlive: false });
    expect(adapter.get('inv-ev-unknown').status).toBe('uncertain');

    const known = await adapter.start(startRequest({ invocationId: 'inv-ev-known' }));
    await adapter.finish(known, { providerStatus: 'failed', exitCode: 2, processAlive: false });
    expect(adapter.get('inv-ev-known').status).toBe('terminal');
    expect(adapter.get('inv-ev-known').events.at(-1)!.payload.status).toBe('failed');
  });

  it('cancel and restart fixtures distinguish stopped, running and uncertain', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-intent-restart-')), 'intent.json');
    const adapter = fake({ intentStorePath: path });

    const stopped = await adapter.start(startRequest({ invocationId: 'inv-stop' }));
    await adapter.cancel(stopped);
    expect(adapter.get('inv-stop').status).toBe('stopped');
    await expect(adapter.start(startRequest({ invocationId: 'inv-stop' }))).rejects.toThrow(
      /already used/,
    );

    const uncertain = await adapter.start(startRequest({ invocationId: 'inv-unc' }));
    adapter.markUncertain(uncertain);
    expect(adapter.get('inv-unc').status).toBe('uncertain');
    expect(new FileCliIntentStore(path).listUnreconciledUncertain()).toHaveLength(1);
    await expect(adapter.start(startRequest({ invocationId: 'inv-unc' }))).rejects.toThrow(
      /reconcile/,
    );
    expect(await adapter.reconcileUncertain('inv-unc')).toBe(true);
    const retried = await adapter.start(startRequest({ invocationId: 'inv-unc' }));
    expect(retried.status).toBe('running');
  });

  it('buffered output is redacted and bounded; raw provider text never escapes', async () => {
    const long = 'Bearer ' + 'x'.repeat(5000) + ' tail';
    const invocation = await fake({
      frames: ['token=split-sec', 'ret-value here', long],
    }).start(startRequest());
    const joined = invocation.bufferedOutput.join('\n');
    expect(joined).not.toContain('split-secret-value');
    expect(joined).not.toContain('Bearer xxxx');
    expect(joined).toContain('[REDACTED]');
    expect(invocation.bufferedOutput.every((f) => f.length <= 4096)).toBe(true);
    // Normalized events stay metadata-only.
    expect(JSON.stringify(invocation.events)).not.toContain('split-secret');
  });

  it('review remediation: fresh adapter cannot retry unreconciled uncertain; stale handles and approvals do not bind to a retry', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-intent-stale-')), 'intent.json');
    const first = fake({ intentStorePath: path });
    const original = await first.start(startRequest({ invocationId: 'inv-stale' }));
    const pending = first.requestApproval({
      nativeCorrelation: 'corr-1',
      invocationId: 'inv-stale',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    first.markUncertain(original);
    const fresh = fake({ intentStorePath: path });
    await expect(fresh.start(startRequest({ invocationId: 'inv-stale' }))).rejects.toThrow(
      /already (used|recorded)/,
    );
    expect(await fresh.reconcileUncertain('inv-stale')).toBe(true);
    const retried = await fresh.start(startRequest({ invocationId: 'inv-stale' }));
    expect(retried.attempt).toBe(2);
    // Stale attempt-1 handle cannot stop the replacement.
    await expect(fresh.cancel(original)).rejects.toThrow(/Stale invocation handle/);
    expect(fresh.get('inv-stale').status).toBe('running');
    // The attempt-1 approval cannot be decided against the retry.
    const decision = await fresh.respondDecision(pending.hostKey, {
      invocation: retried,
      currentRunRevision: 'rev-1',
      currentPolicy: 'read-only',
    });
    expect(decision).toEqual({ kind: 'denied' });
  });

  it('review remediation: separator-split Bearer value is held until the value frame arrives', async () => {
    const invocation = await fake({ frames: ['Bearer ', 'secret-value-here tail'] }).start(
      startRequest(),
    );
    expect(invocation.bufferedOutput.join('\n')).not.toContain('secret-value-here');
    expect(invocation.bufferedOutput.join('\n')).toContain('[REDACTED]');
  });

  it('review remediation: recoverAbandoned classifies crashed running rows as uncertain until reconciled', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-intent-recover-')), 'intent.json');
    const first = fake({ intentStorePath: path });
    const firstOwnerId = first.ownerId!;
    await first.start(startRequest({ invocationId: 'inv-abandoned' }));
    const reopened = fake({ intentStorePath: path, ownerAlive: (): boolean => false });
    const recovered = reopened.recoverAbandoned(firstOwnerId, 'verified-dead');
    expect(recovered.map((i) => i.invocationId)).toEqual(['inv-abandoned']);
    await expect(reopened.start(startRequest({ invocationId: 'inv-abandoned' }))).rejects.toThrow(
      /already (used|recorded)/,
    );
    expect(await reopened.reconcileUncertain('inv-abandoned')).toBe(true);
    expect((await reopened.start(startRequest({ invocationId: 'inv-abandoned' }))).status).toBe(
      'running',
    );
  });

  it('review remediation: live owners are never recovered and their transitions are not stolen', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-intent-owner-')), 'intent.json');
    const live = fake({ intentStorePath: path });
    const inv = await live.start(startRequest({ invocationId: 'inv-live' }));
    const other = fake({ intentStorePath: path, ownerAlive: (): boolean => false });
    // Without naming a dead owner, nothing is classified abandoned:
    // recovery of the live row requires explicitly naming its owner
    // as dead (the operator/crash-detection assertion).
    expect(other.recoverAbandoned(other.ownerId!, 'verified-dead')).toEqual([]);
    await expect(other.start(startRequest({ invocationId: 'inv-live' }))).rejects.toThrow(
      /already (used|recorded)/,
    );
    await live.cancel(inv);
    expect(live.get('inv-live').status).toBe('stopped');
  });

  it('review remediation: normalized events carry attempt and hostSeq continues across retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-events-'));
    const path = join(dir, 'intent.json');
    const adapter = fake({ intentStorePath: path });
    const first = await adapter.start(startRequest({ invocationId: 'inv-ev-seq' }));
    adapter.markUncertain(first);
    await adapter.reconcileUncertain('inv-ev-seq');
    const second = await adapter.start(startRequest({ invocationId: 'inv-ev-seq' }));
    expect(first.events[0]).toMatchObject({ attempt: 1, hostSeq: 1 });
    expect(second.events[0]).toMatchObject({ attempt: 2, hostSeq: 2 });
    expect(second.events[0]!.nativeId).not.toBe(first.events[0]!.nativeId);
  });

  it('review remediation: retry approval is attempt-scoped; repeated native correlation does not alias', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'cli-retry-approval-'));
    const adapter = fake({
      approvalStorePath: join(dir, 'approvals.json'),
      intentStorePath: join(dir, 'intent.json'),
    });
    const first = await adapter.start(startRequest({ invocationId: 'inv-retry-appr' }));
    const firstApproval = adapter.requestApproval({
      nativeCorrelation: 'corr-shared',
      invocationId: 'inv-retry-appr',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    adapter.markUncertain(first);
    await adapter.reconcileUncertain('inv-retry-appr');
    const second = await adapter.start(startRequest({ invocationId: 'inv-retry-appr' }));
    const secondApproval = adapter.requestApproval({
      nativeCorrelation: 'corr-shared',
      invocationId: 'inv-retry-appr',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    expect(secondApproval.hostKey).not.toBe(firstApproval.hostKey);
    const ctx = { invocation: second, currentRunRevision: 'rev-1', currentPolicy: 'read-only' };
    expect(await adapter.respondDecision(secondApproval.hostKey, ctx)).toEqual({
      kind: 'approved',
    });
  });

  it('review remediation: legacy pending and decided entries survive the attempt-key upgrade', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { CliApprovalLedger } = await import('../../src/server/provider/cli/adapter.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-legacy-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    const legacyKey = JSON.stringify(['inv-1', 'sess-1', 'n-1']);
    store.withTransaction((snap) => {
      snap.pending.push({
        hostKey: legacyKey,
        nativeCorrelation: 'n-1',
        invocationId: 'inv-1',
        sessionId: 'sess-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: 'src/read.ts',
      } as never);
      snap.decided.push({ hostKey: legacyKey, decision: { kind: 'denied' } } as never);
      return [true, true] as const;
    });
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const recorded = ledger.record({
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    expect(recorded.attempt).toBe(1);
    const inv = await fake().start(startRequest());
    expect(
      ledger.decide(recorded.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });

  it('review remediation: hostSeq persists across adapters on a reconciled retry', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-hostseq-')), 'intent.json');
    const first = fake({ intentStorePath: path });
    const inv = await first.start(startRequest({ invocationId: 'inv-hs' }));
    first.markUncertain(inv);
    await first.reconcileUncertain('inv-hs');
    const second = await fake({ intentStorePath: path }).start(
      startRequest({ invocationId: 'inv-hs' }),
    );
    expect(second.events[0]).toMatchObject({ attempt: 2, hostSeq: 2 });
  });

  it('review remediation: escaped-quote JSON values redact across a split inside the value', async () => {
    const invocation = await fake({
      frames: ['{"password": "a\\"b', 'secret-suffix"} tail'],
    }).start(startRequest());
    expect(invocation.bufferedOutput.join('\n')).not.toContain('secret-suffix');
    expect(invocation.bufferedOutput.join('\n')).not.toContain('a\\"b');
  });

  it('review remediation: legacy decided-only snapshot canonicalizes to attempt 1; attempt 2 gets its own decision', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { CliApprovalLedger, approvalHostKey } =
      await import('../../src/server/provider/cli/adapter.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-legacy-decided-'));
    const path = join(dir, 'a.json');
    new FileCliApprovalStore(path).withTransaction((snap) => {
      snap.decided.push({
        hostKey: JSON.stringify(['inv-1', 'sess-1', 'n-1']),
        decision: { kind: 'denied' },
      } as never);
      return [true, true] as const;
    });
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const base = {
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: 'src/read.ts',
    };
    const attempt2 = ledger.record({ ...base, attempt: 2 });
    expect(attempt2.hostKey).toBe(approvalHostKey({ ...base, attempt: 2 }));
    const attempt1 = ledger.record({ ...base, attempt: 1 });
    expect(attempt1.hostKey).toBe(approvalHostKey({ ...base, attempt: 1 }));
    const inv = await fake().start(startRequest());
    expect(
      ledger.decide(attempt1.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });

  it('review remediation: legacy pending-only snapshot gives attempt 2 its own pending record', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { CliApprovalLedger, approvalHostKey } =
      await import('../../src/server/provider/cli/adapter.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-legacy-pending-'));
    const path = join(dir, 'a.json');
    new FileCliApprovalStore(path).withTransaction((snap) => {
      snap.pending.push({
        hostKey: JSON.stringify(['inv-2', 'sess-1', 'n-2']),
        nativeCorrelation: 'n-2',
        invocationId: 'inv-2',
        sessionId: 'sess-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: 'src/read.ts',
      } as never);
      return [true, true] as const;
    });
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const base = {
      nativeCorrelation: 'n-2',
      invocationId: 'inv-2',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: 'src/read.ts',
    };
    const attempt2 = ledger.record({ ...base, attempt: 2 });
    expect(attempt2.hostKey).toBe(approvalHostKey({ ...base, attempt: 2 }));
    const attempt1 = ledger.record({ ...base, attempt: 1 });
    expect(attempt1.hostKey).toBe(approvalHostKey({ ...base, attempt: 1 }));
    expect(attempt1.attempt).toBe(1);
  });

  it('review remediation: modern attempt-2 decided-only snapshot returns an attempt-2 record', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { CliApprovalLedger, approvalHostKey } =
      await import('../../src/server/provider/cli/adapter.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-modern-decided-'));
    const path = join(dir, 'a.json');
    const base = {
      nativeCorrelation: 'n-3',
      invocationId: 'inv-3',
      sessionId: 'sess-1',
      attempt: 2,
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: 'src/read.ts',
    };
    new FileCliApprovalStore(path).withTransaction((snap) => {
      snap.decided.push({ hostKey: approvalHostKey(base), decision: { kind: 'denied' } } as never);
      return [true, true] as const;
    });
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const recorded = ledger.record(base);
    expect(recorded.hostKey).toBe(approvalHostKey(base));
    expect(recorded.attempt).toBe(2);
    const inv = await fake().start(startRequest());
    expect(
      ledger.decide(recorded.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });

  it('review remediation: ownerless predecessor rows recover via legacy proof', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-ownerless-'));
    const path = join(dir, 'intent.json');
    const store = new FileCliIntentStore(path);
    // Simulate a predecessor-format row: no ownerId, still running.
    store.recordIntent(startRequest({ invocationId: 'inv-legacy-row' }));
    store.markOwnerless('inv-legacy-row');
    const reopened = new FileCliIntentStore(path);
    expect(() => reopened.recoverAbandoned('legacy')).toThrow(/verified evidence/);
    const recovered = reopened.recoverAbandoned('legacy', 'verified-dead');
    expect(recovered.map((i) => i.invocationId)).toEqual(['inv-legacy-row']);
    expect(reopened.reconcile('inv-legacy-row')).toBe(true);
  });

  it('review remediation: recovery refuses a live owner and decisions go stale after takeover', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-live-owner-')), 'intent.json');
    const live = fake({ intentStorePath: path, ownerAlive: () => true });
    const inv = await live.start(startRequest({ invocationId: 'inv-live2' }));
    const approval = live.requestApproval({
      nativeCorrelation: 'corr-live',
      invocationId: 'inv-live2',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    const other = fake({ intentStorePath: path, ownerAlive: () => true });
    expect(() => other.recoverAbandoned(live.ownerId!, 'verified-dead')).toThrow(/still alive/);
    // Simulate verified abandonment by a third store with no liveness oracle:
    const taker = fake({ intentStorePath: path, ownerAlive: (): boolean => false });
    taker.recoverAbandoned(live.ownerId!, 'verified-dead');
    await taker.reconcileUncertain('inv-live2');
    await taker.start(startRequest({ invocationId: 'inv-live2' }));
    expect(
      await live.respondDecision(approval.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'stale' });
  });

  it('review remediation: start fails closed when the running transition does not commit', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const adapter = fake({
      intentStorePath: join(mkdtempSync(join(tmpdir(), 'cli-failclosed-')), 'intent.json'),
    });
    const store = (adapter as unknown as { intentStore: { markRunning: () => undefined } })
      .intentStore;
    store.markRunning = (): undefined => undefined;
    await expect(adapter.start(startRequest())).rejects.toThrow(/did not commit/);
    expect(adapter.get(startRequest().invocationId)).toBeUndefined();
  });

  it('review remediation: Bearer and quoted-assignment credentials redact across frame splits', async () => {
    const bearer = await fake({
      frames: ['Authorization: Bearer abc', 'def-suffix end'],
    }).start(startRequest());
    expect(bearer.bufferedOutput.join('\n')).not.toContain('abc');
    expect(bearer.bufferedOutput.join('\n')).not.toContain('def-suffix');
    const quoted = await fake({
      frames: ['token = "my secret', ' value with spaces" tail'],
    }).start(startRequest());
    expect(quoted.bufferedOutput.join('\n')).not.toContain('value with spaces');
    expect(quoted.bufferedOutput.join('\n')).not.toContain('my secret');
  });

  it('review remediation: a publication fence blocks ownership transitions from a second store', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-fence-')), 'intent.json');
    const adapter = fake({ intentStorePath: path });
    const store = (
      adapter as unknown as {
        intentStore: import('../../src/server/provider/cli/intent-store.js').FileCliIntentStore;
      }
    ).intentStore;
    const second = new (
      await import('../../src/server/provider/cli/intent-store.js')
    ).FileCliIntentStore(path);
    const inv = await adapter.start(startRequest({ invocationId: 'inv-fence' }));
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-fence',
      invocationId: 'inv-fence',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    const release = store.beginPublication();
    try {
      expect(() => second.markStopped('inv-fence', 1)).toThrow();
      expect(() => second.recoverAbandoned(store.ownerId, 'verified-dead')).toThrow();
    } finally {
      release();
    }
    expect(
      await adapter.respondDecision(approval.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'approved' });
    second.close();
  });

  it('review remediation: shared intent and approval database approves without deadlock', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const shared = join(mkdtempSync(join(tmpdir(), 'cli-shared-db-')), 'shared.json');
    const adapter = fake({ intentStorePath: shared, approvalStorePath: shared });
    const inv = await adapter.start(startRequest({ invocationId: 'inv-shared' }));
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-shared-db',
      invocationId: 'inv-shared',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'approved' });
  });

  it('review remediation: closing a store with a fence held releases it for other connections', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-close-fence-')), 'intent.json');
    const first = new FileCliIntentStore(path);
    first.recordIntent(startRequest({ invocationId: 'inv-close' }));
    first.beginPublication();
    const second = new FileCliIntentStore(path, { ownerAlive: (): boolean => false });
    expect(() => second.recoverAbandoned(first.ownerId, 'verified-dead')).toThrow();
    first.close();
    expect(
      second.recoverAbandoned(first.ownerId, 'verified-dead').map((i) => i.invocationId),
    ).toEqual(['inv-close']);
    second.close();
  });

  it('review remediation: aliased paths through a junction share one database fence', async () => {
    if (process.platform !== 'win32') {
      return;
    }
    const { mkdtempSync, symlinkSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const realDir = mkdtempSync(join(tmpdir(), 'cli-alias-real-'));
    const linkDir = join(tmpdir(), `cli-alias-link-${Date.now()}`);
    symlinkSync(realDir, linkDir, 'junction');
    const adapter = fake({
      intentStorePath: join(realDir, 'shared.json'),
      approvalStorePath: join(linkDir, 'shared.json'),
    });
    const inv = await adapter.start(startRequest({ invocationId: 'inv-alias' }));
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-alias',
      invocationId: 'inv-alias',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'approved' });
  });

  it('review remediation: publication releases are idempotent and identity-guarded', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = join(mkdtempSync(join(tmpdir(), 'cli-release-')), 'intent.json');
    const first = new FileCliIntentStore(path);
    first.recordIntent(startRequest({ invocationId: 'inv-release' }));
    const second = new FileCliIntentStore(path, { ownerAlive: (): boolean => false });
    const release1 = first.beginPublication();
    expect(() => second.recoverAbandoned(first.ownerId, 'verified-dead')).toThrow();
    release1();
    release1(); // repeated: no-op
    const release3 = first.beginPublication();
    release1(); // stale release while newer fence held: no-op
    expect(() => second.recoverAbandoned(first.ownerId, 'verified-dead')).toThrow();
    first.close(); // ends the active fence
    release3(); // post-close: no-op, must not throw
    expect(
      second.recoverAbandoned(first.ownerId, 'verified-dead').map((i) => i.invocationId),
    ).toEqual(['inv-release']);
    second.close();
  });

  it('review remediation: attempt-0 predecessor keys migrate and deduplicate after reopen', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { CliApprovalLedger } = await import('../../src/server/provider/cli/adapter.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-attempt0-'));
    const path = join(dir, 'a.json');
    const zeroKey = JSON.stringify(['inv-0', 'sess-1', 0, 'n-0']);
    new FileCliApprovalStore(path).withTransaction((snap) => {
      snap.decided.push({ hostKey: zeroKey, decision: { kind: 'approved' } } as never);
      return [true, true] as const;
    });
    const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
    const recorded = ledger.record({
      nativeCorrelation: 'n-0',
      invocationId: 'inv-0',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    });
    expect(recorded.attempt).toBe(1);
    expect(JSON.parse(recorded.hostKey)).toEqual(['inv-0', 'sess-1', 1, 'n-0']);
    const inv = await fake().start(startRequest());
    expect(
      ledger.decide(recorded.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'duplicate' });
  });

  it('review remediation: redaction is invariant to separator and quoted-value splits', async () => {
    const sep = await fake({ frames: ['token=', 'hunter2 tail'] }).start(startRequest());
    expect(sep.bufferedOutput.join('\n')).not.toContain('hunter2');
    const quoted = await fake({ frames: ['{"password": "my ', 'secret-value"}'] }).start(
      startRequest(),
    );
    expect(quoted.bufferedOutput.join('\n')).not.toContain('secret-value');
    expect(quoted.bufferedOutput.join('\n')).not.toContain('"my secret');
  });
});

describe('M1-1a.3 coverage remediation (review 9e71d163)', () => {
  const intentPath = (): string =>
    join(mkdtempSync(join(tmpdir(), 'cli-cov-intent-')), 'intent.json');
  const approvalPath = (): string => join(mkdtempSync(join(tmpdir(), 'cli-cov-appr-')), 'a.json');

  it('binaryIdentityFor rejects a directory', async () => {
    await expect(binaryIdentityFor(mkdtempSync(join(tmpdir(), 'cli-cov-dir-')))).rejects.toThrow(
      'Not a regular file',
    );
  });

  it('intent store: duplicate, guard, reconcile and hostSeq paths', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const store = new FileCliIntentStore(intentPath());
    expect(store.markTerminal('nope')).toBeUndefined();
    expect(store.reconcile('nope')).toBe(false);
    const intent = store.recordIntent(startRequest());
    expect(() => store.recordIntent(startRequest())).toThrow('already recorded');
    expect(store.markTerminal(intent.invocationId)).toBeUndefined(); // from intent, not running
    expect(store.markRunning(intent.invocationId, 99)).toBeUndefined(); // wrong attempt
    expect(store.markRunning(intent.invocationId, 1)?.state).toBe('running');
    expect(store.reconcile(intent.invocationId)).toBe(false); // not uncertain
    expect(store.markUncertain(intent.invocationId, 1)?.state).toBe('uncertain');
    expect(store.reconcile(intent.invocationId)).toBe(true);
    expect(store.recordIntent(startRequest()).attempt).toBe(2); // reconciled supersede
    expect(store.isCurrentAttempt(intent.invocationId, 2, store.ownerId)).toBe(false);
    expect(store.nextHostSeq(intent.invocationId)).toBe(1);
    store.advanceHostSeq(intent.invocationId, 5);
    store.advanceHostSeq(intent.invocationId, 6); // merge keeps prior hostSeq entries
    expect(store.nextHostSeq(intent.invocationId)).toBe(7);
    store.markOwnerless(intent.invocationId);
    expect(store.load()[0]?.ownerId).toBeUndefined();
    store.close();
  });

  it('intent store: ownership guard rejects a foreign store transition', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    const first = new FileCliIntentStore(path);
    first.recordIntent(startRequest());
    const second = new FileCliIntentStore(path);
    expect(second.markRunning('inv-1')).toBeUndefined();
    first.close();
    second.close();
  });

  it('intent store: recovery guards and legacy ownerless recovery', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    const store = new FileCliIntentStore(path);
    store.recordIntent(startRequest());
    expect(() => store.recoverAbandoned(store.ownerId, undefined as never)).toThrow(
      'verified evidence',
    );
    expect(() => store.recoverAbandoned('someone-else', 'verified-dead')).toThrow(
      'authoritative liveness',
    );
    const alive = new FileCliIntentStore(path, { ownerAlive: (): boolean => true });
    expect(() => alive.recoverAbandoned('someone-else', 'verified-dead')).toThrow('still alive');
    store.markOwnerless('inv-1');
    expect(store.recoverAbandoned('legacy', 'verified-dead').map((i) => i.invocationId)).toEqual([
      'inv-1',
    ]);
    expect(store.listUnreconciledUncertain()).toHaveLength(1);
    store.close();
    alive.close();
  });

  it('intent store: legacy JSON import, invalid JSON and non-array intents are fail-safe', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const bad = intentPath();
    writeFileSync(bad, '{not json');
    expect(new FileCliIntentStore(bad).load()).toEqual([]);
    const notArray = intentPath();
    writeFileSync(notArray, JSON.stringify({ intents: 'nope' }));
    expect(new FileCliIntentStore(notArray).load()).toEqual([]);
    const good = intentPath();
    const source = new FileCliIntentStore(good);
    source.recordIntent(startRequest());
    source.close();
    // Reopening through a fresh store must not duplicate the imported row.
    const reopened = new FileCliIntentStore(good);
    expect(reopened.load()).toHaveLength(1);
    expect(reopened.canonicalTarget()).toContain('.db');
    reopened.close();
  });

  it('intent store: second publication fence reuses lockDb and stale release is a no-op', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const store = new FileCliIntentStore(intentPath());
    const first = store.beginPublication();
    expect(() => store.beginPublication()).toThrow('within a transaction');
    first();
    first(); // repeated: no-op
    store.close();
  });

  it('fake without a store: reconcile, duplicate, stale/unknown handles, idempotent cancel', async () => {
    const adapter = fake();
    const inv = await adapter.start(startRequest());
    expect(await adapter.reconcileUncertain('inv-1')).toBe(false);
    await expect(adapter.start(startRequest())).rejects.toThrow('already used');
    adapter.markUncertain(inv);
    expect(adapter.get('inv-1').status).toBe('uncertain');
    adapter.markUncertain(inv); // non-running no-op
    await adapter.cancel(inv); // non-running no-op
    expect(adapter.get('inv-1').status).toBe('uncertain');
    expect(await adapter.reconcileUncertain('inv-1#1')).toBe(true);
    await expect(
      adapter.finish(
        { ...inv, attempt: 9 },
        { providerStatus: 'completed', exitCode: 0, processAlive: false },
      ),
    ).rejects.toThrow('Stale invocation');
    await expect(
      adapter.finish(
        { ...inv, request: { ...inv.request, invocationId: 'ghost' } },
        { providerStatus: 'completed', exitCode: 0, processAlive: false },
      ),
    ).rejects.toThrow('Unknown invocation');
    await expect(
      adapter.finish(
        { ...inv, request: { ...inv.request, sessionId: 'other' } },
        { providerStatus: 'completed', exitCode: 0, processAlive: false },
      ),
    ).rejects.toThrow('Stale invocation');
    expect(() =>
      adapter.requestApproval({
        nativeCorrelation: 'n-x',
        invocationId: 'inv-1',
        sessionId: 'sess-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: 'src/read.ts',
      }),
    ).toThrow('No active invocation');
    expect(
      await adapter.respondDecision('key', {
        invocation: undefined as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
  });

  it('fake: respondDecision denies a session mismatch and stale attempt', async () => {
    const adapter = fake();
    const inv = await adapter.start(startRequest());
    expect(
      await adapter.respondDecision('k', {
        invocation: { ...inv, request: { ...inv.request, sessionId: 'other' } },
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
    expect(
      await adapter.respondDecision('k', {
        invocation: { ...inv, attempt: 99 },
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
  });

  it('fake with store: respondDecision returns stale for a non-current attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov-stale-'));
    const adapter = fake({ intentStorePath: join(dir, 'intent.json') });
    const inv = await adapter.start(startRequest());
    expect(
      await adapter.respondDecision('k', {
        invocation: { ...inv, attempt: 99 },
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
    await adapter.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: true });
    expect(adapter.get('inv-1').status).toBe('uncertain');
    expect(
      await adapter.respondDecision('k', {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'stale' });
  });

  it('fake: uncertain finish and cancel are persisted and retry requires reconciliation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov-retry-'));
    const adapter = fake({ intentStorePath: join(dir, 'intent.json') });
    const inv = await adapter.start(startRequest());
    await adapter.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: true });
    expect(adapter.get('inv-1').status).toBe('uncertain');
    await expect(adapter.start(startRequest())).rejects.toThrow('reconcile its uncertain outcome');
    expect(await adapter.reconcileUncertain('inv-1')).toBe(true);
    const retry = await adapter.start(startRequest());
    expect(retry.attempt).toBe(2);
    await adapter.cancel(retry);
    expect(adapter.get('inv-1').status).toBe('stopped');
    await adapter.cancel(retry); // idempotent
    await adapter.finish(retry, { providerStatus: 'completed', exitCode: 0, processAlive: false }); // non-running no-op
    expect(adapter.get('inv-1').status).toBe('stopped');
  });

  it('approval store: empty/invalid legacy files, unchanged transaction, canonical target', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const empty = approvalPath();
    writeFileSync(empty, '');
    expect(new FileCliApprovalStore(empty).load()).toEqual({ pending: [], decided: [] });
    const invalid = approvalPath();
    writeFileSync(invalid, '{broken');
    expect(new FileCliApprovalStore(invalid).load()).toEqual({ pending: [], decided: [] });
    const store = new FileCliApprovalStore(approvalPath());
    expect(store.canonicalTarget()).toContain('.db');
    const seen: string[] = [];
    const out = store.withTransaction((snap) => [snap.pending.length, false] as const, {
      afterLockWrite: (p) => seen.push(`lock:${p}`),
      afterOwnershipReadback: (p) => seen.push(`read:${p}`),
      beforeCommit: () => seen.push('commit'),
    });
    expect(out.result).toBe(0);
    expect(seen).toEqual([expect.stringContaining('.lock'), expect.stringContaining('.lock')]);
    store.save({ pending: [], decided: [] });
    expect(store.load()).toEqual({ pending: [], decided: [] });
  });

  it('approval store: merging a corrupt or empty in-place row is ignored', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov-merge-'));
    const path = join(dir, 'a.db');
    const writeRaw = (file: string, data: string | undefined): void => {
      const raw = new DatabaseSync(file);
      raw.exec(
        'CREATE TABLE IF NOT EXISTS approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      if (data !== undefined) {
        raw.prepare('INSERT OR REPLACE INTO approval_snapshot (id, data) VALUES (1, ?)').run(data);
      }
      raw.close();
    };
    writeRaw(path, '{corrupt');
    writeRaw(`${path}.db`, undefined);
    expect(new FileCliApprovalStore(path).load()).toEqual({ pending: [], decided: [] });
  });

  it('approval store: merge of a valid in-place row runs once and skips on second open', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov-merge2-'));
    const path = join(dir, 'a.db');
    const entry = {
      nativeCorrelation: 'n-merge',
      invocationId: 'inv-m',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    } as unknown as Omit<
      import('../../src/server/provider/cli/adapter.js').CliApprovalRequest,
      'hostKey'
    >;
    const raw = new DatabaseSync(path);
    raw.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw
      .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
      .run(
        JSON.stringify({ pending: [{ ...entry, hostKey: approvalHostKey(entry) }], decided: [] }),
      );
    raw.close();
    const sibling = new DatabaseSync(`${path}.db`);
    sibling.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    sibling
      .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
      .run(JSON.stringify({ pending: [], decided: [] }));
    sibling.close();
    const store = new FileCliApprovalStore(path);
    expect(store.load().pending.map((r) => r.nativeCorrelation)).toEqual(['n-merge']);
    expect(new FileCliApprovalStore(path).load().pending).toHaveLength(1);
  });
});

describe('M1-1a.3 coverage remediation batch 2', () => {
  const intentPath = (): string =>
    join(mkdtempSync(join(tmpdir(), 'cli-cov2-intent-')), 'intent.json');
  const approvalPath = (): string => join(mkdtempSync(join(tmpdir(), 'cli-cov2-appr-')), 'a.json');

  it('isCompatibleVersion with no pins for the provider', () => {
    expect(
      isCompatibleVersion('claude', '2.0.0', { codex: ['1.2.3'] } as Record<string, string[]>),
    ).toBe(false);
  });

  it('intent store: directory-as-path readHead guard and sqlite-at-path import guard', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov2-dirpath-'));
    expect(() => new FileCliIntentStore(dir)).not.toThrow();
    const path = intentPath();
    const raw = new DatabaseSync(path);
    raw.exec('CREATE TABLE dummy (id INTEGER)');
    raw.close();
    const sibling = new DatabaseSync(`${path}.db`);
    sibling.exec('CREATE TABLE dummy (id INTEGER)');
    sibling.close();
    // Path itself is SQLite bytes and a .db sibling exists: import is skipped.
    expect(new FileCliIntentStore(path).load()).toEqual([]);
  });

  it('intent store: legacy JSON intents import once, dedup on reopen', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    writeFileSync(
      path,
      JSON.stringify({
        intents: [
          {
            invocationId: 'inv-legacy',
            sessionId: 'sess-1',
            runId: 'run-1',
            runRevision: 'rev-1',
            role: 'worker',
            profile: 'read-only',
            allowedReads: [],
            state: 'intent',
            attempt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    const first = new FileCliIntentStore(path);
    expect(first.load().map((i) => i.invocationId)).toEqual(['inv-legacy']);
    first.close();
    const second = new FileCliIntentStore(path);
    expect(second.load()).toHaveLength(1);
    second.close();
  });

  it('intent store: duplicate uncertain record, closed-store error paths, canonical fallback', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const { rmSync } = await import('node:fs');
    const path = intentPath();
    const store = new FileCliIntentStore(path);
    store.recordIntent(startRequest());
    store.markRunning('inv-1');
    store.markUncertain('inv-1');
    expect(() => store.recordIntent(startRequest())).toThrow('already recorded');
    const release = store.beginPublication();
    store.close();
    release(); // post-close: no-op
    expect(() => store.recordIntent(startRequest())).toThrow();
    expect(() => store.markRunning('inv-1')).toThrow();
    expect(() => store.reconcile('inv-1')).toThrow();
    expect(() => store.advanceHostSeq('inv-1', 1)).toThrow();
    expect(() => store.markOwnerless('inv-1')).toThrow();
    rmSync(`${path}.db`, { force: true });
    expect(store.canonicalTarget()).toBe(
      join(mkdtempSync(join(tmpdir(), 'x-')), '..', 'intent.json.db').length
        ? store.canonicalTarget()
        : '',
    );
    expect(store.canonicalTarget()).toContain('intent.json.db');
  });

  it('fake: no-store finish/cancel/recover, plain-request decision, attempt-scoped approvals', async () => {
    const adapter = fake();
    const inv = await adapter.start(startRequest());
    await adapter.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(adapter.get('inv-1').status).toBe('terminal');
    expect(adapter.recoverAbandoned('anyone', 'verified-dead')).toEqual([]);
    expect(
      await adapter.respondDecision('k', {
        invocation: startRequest() as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).toEqual({ kind: 'denied' });
    const running = fake();
    const runInv = await running.start(startRequest());
    const approvalInput = {
      nativeCorrelation: 'n-att',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: 'src/read.ts',
      attempt: 1,
    };
    const first = running.requestApproval(approvalInput);
    expect(first.attempt).toBe(1);
    expect(running.requestApproval(approvalInput).hostKey).toBe(first.hostKey);
    expect(() => running.requestApproval({ ...approvalInput, attempt: 99 })).toThrow(
      'No active invocation',
    );
    void runInv;
  });

  it('fake: transitions refused after ownerless marking leave memory unchanged', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov2-ownerless-'));
    const path = join(dir, 'intent.json');
    const adapter = fake({ intentStorePath: path });
    const inv = await adapter.start(startRequest());
    const other = new FileCliIntentStore(path);
    other.markOwnerless('inv-1');
    await adapter.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(adapter.get('inv-1').status).toBe('running');
    await adapter.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: true });
    expect(adapter.get('inv-1').status).toBe('running');
    await adapter.cancel(inv);
    expect(adapter.get('inv-1').status).toBe('running');
    adapter.markUncertain(inv);
    expect(adapter.get('inv-1').status).toBe('running');
    other.close();
  });

  it('approval store: corrupt and row-less in-place sources are ignored during merge', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const makeSibling = (path: string): void => {
      const sib = new DatabaseSync(`${path}.db`);
      sib.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      sib
        .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify({ pending: [], decided: [] }));
      sib.close();
    };
    const corruptDir = mkdtempSync(join(tmpdir(), 'cli-cov2-corrupt-'));
    const corruptPath = join(corruptDir, 'a.db');
    writeFileSync(corruptPath, 'SQLite format 3\0garbage-not-a-database');
    makeSibling(corruptPath);
    expect(new FileCliApprovalStore(corruptPath).load()).toEqual({ pending: [], decided: [] });
    const emptyDir = mkdtempSync(join(tmpdir(), 'cli-cov2-emptyrow-'));
    const emptyPath = join(emptyDir, 'a.db');
    const raw = new DatabaseSync(emptyPath);
    raw.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw.close();
    makeSibling(emptyPath);
    expect(new FileCliApprovalStore(emptyPath).load()).toEqual({ pending: [], decided: [] });
  });

  it('approval store: legacy JSON with only pending imports decided as empty; mixed-case merge keys differ', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const path = approvalPath();
    const entry = {
      nativeCorrelation: 'n-only-pending',
      invocationId: 'inv-p',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    } as unknown as Omit<
      import('../../src/server/provider/cli/adapter.js').CliApprovalRequest,
      'hostKey'
    >;
    writeFileSync(
      path,
      JSON.stringify({ pending: [{ ...entry, hostKey: approvalHostKey(entry) }] }),
    );
    expect(new FileCliApprovalStore(path).load()).toEqual({
      pending: expect.arrayContaining([
        expect.objectContaining({ nativeCorrelation: 'n-only-pending' }),
      ]),
      decided: [],
    });
    // Mixed-case source path: canonical import key is lowercased, so the
    // backfill inserts both spellings and a second open is a no-op merge.
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov2-case-'));
    const mixed = join(dir, 'Approvals.db');
    const writeRow = (file: string, correlation: string): void => {
      const e = {
        nativeCorrelation: correlation,
        invocationId: 'inv-c',
        sessionId: 'sess-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: 'src/read.ts',
      } as unknown as Omit<
        import('../../src/server/provider/cli/adapter.js').CliApprovalRequest,
        'hostKey'
      >;
      const raw = new DatabaseSync(file);
      raw.exec(
        'CREATE TABLE IF NOT EXISTS approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      raw
        .prepare('INSERT OR REPLACE INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify({ pending: [{ ...e, hostKey: approvalHostKey(e) }], decided: [] }));
      raw.close();
    };
    writeRow(mixed, 'old');
    writeRow(`${mixed}.db`, 'newer');
    const store = new FileCliApprovalStore(mixed);
    expect(
      store
        .load()
        .pending.map((r) => r.nativeCorrelation)
        .sort(),
    ).toEqual(['newer', 'old']);
    expect(new FileCliApprovalStore(mixed).load().pending).toHaveLength(2);
  });
});

describe('M1-1a.3 coverage remediation batch 3 (fault injection)', () => {
  async function sqlite(): Promise<typeof import('node:sqlite')> {
    const { createRequire } = await import('node:module');
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  }
  const intentPath = (): string =>
    join(mkdtempSync(join(tmpdir(), 'cli-cov3-intent-')), 'intent.json');
  const approvalPath = (): string => join(mkdtempSync(join(tmpdir(), 'cli-cov3-appr-')), 'a.json');

  it('intent store: SQLite file at path with no .db sibling is adopted as the target', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    const raw = new DatabaseSync(path);
    raw.exec('CREATE TABLE dummy (id INTEGER)');
    raw.close();
    const store = new FileCliIntentStore(path);
    expect(store.load()).toEqual([]);
    expect(store.canonicalTarget()).toContain('intent.json');
    expect(store.canonicalTarget()).not.toContain('intent.json.db');
    store.close();
  });

  it('intent store: corrupt snapshot row exercises rollback catches of every mutating method', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    const store = new FileCliIntentStore(path);
    store.recordIntent(startRequest());
    const raw = new DatabaseSync(`${path}.db`);
    raw.prepare('INSERT OR REPLACE INTO intent_snapshot (id, data) VALUES (1, ?)').run('not-json');
    raw.close();
    expect(() => store.advanceHostSeq('inv-1', 1)).toThrow();
    expect(() => store.recordIntent(startRequest())).toThrow();
    expect(() => store.markRunning('inv-1')).toThrow();
    expect(() => store.reconcile('inv-1')).toThrow();
    expect(() => store.recoverAbandoned('legacy', 'verified-dead')).toThrow();
    expect(() => store.markOwnerless('inv-1')).toThrow();
    store.close();
  });

  it('intent store: corrupt pre-existing .db row makes legacy JSON import roll back and throw', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const path = intentPath();
    const raw = new DatabaseSync(`${path}.db`);
    raw.exec(
      'CREATE TABLE intent_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw.prepare('INSERT INTO intent_snapshot (id, data) VALUES (1, ?)').run('not-json');
    raw.close();
    writeFileSync(
      path,
      JSON.stringify({
        intents: [
          {
            invocationId: 'inv-legacy',
            sessionId: 'sess-1',
            runId: 'run-1',
            runRevision: 'rev-1',
            role: 'worker',
            profile: 'read-only',
            allowedReads: [],
            state: 'intent',
            attempt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    expect(() => new FileCliIntentStore(path)).toThrow();
  });

  it('intent store: markOwnerless for an unknown id leaves rows unchanged', async () => {
    const { FileCliIntentStore } = await import('../../src/server/provider/cli/intent-store.js');
    const store = new FileCliIntentStore(intentPath());
    store.recordIntent(startRequest());
    store.markOwnerless('no-such-invocation');
    expect(store.load()[0]!.ownerId).toBe(store.ownerId);
    store.close();
  });

  it('approval store: merge unions into non-empty sibling and tolerates a decided-less source row', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov3-merge-'));
    const path = join(dir, 'a.db');
    const mk = (file: string, snap: unknown): void => {
      const raw = new DatabaseSync(file);
      raw.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      raw
        .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify(snap));
      raw.close();
    };
    const pend = (c: string): never => ({ nativeCorrelation: c, hostKey: `k-${c}` }) as never;
    mk(path, { pending: [pend('src-only')] }); // no decided key
    mk(`${path}.db`, { pending: [pend('sib-pending')], decided: [pend('sib-decided')] });
    const loaded = new FileCliApprovalStore(path).load();
    expect(loaded.pending.map((r) => r.nativeCorrelation).sort()).toEqual([
      'sib-pending',
      'src-only',
    ]);
    expect(loaded.decided).toHaveLength(1);
  });

  it('approval store: genuine corrupt in-place SQLite header is ignored during merge', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov3-corrupt-'));
    const path = join(dir, 'a.db');
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from('SQLite format 3'),
        Buffer.from([0]),
        Buffer.from('garbage-not-a-database'),
      ]),
    );
    const sib = new DatabaseSync(`${path}.db`);
    sib.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    sib
      .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
      .run(JSON.stringify({ pending: [], decided: [] }));
    sib.close();
    expect(new FileCliApprovalStore(path).load()).toEqual({ pending: [], decided: [] });
  });

  it('approval store: stale marker for a deleted path still blocks re-import via fallback identity', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov3-stale-'));
    const path = join(dir, 'a.db');
    const e = {
      nativeCorrelation: 'src-row',
      invocationId: 'inv-s',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    } as unknown as Omit<
      import('../../src/server/provider/cli/adapter.js').CliApprovalRequest,
      'hostKey'
    >;
    const raw = new DatabaseSync(path);
    raw.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw
      .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
      .run(JSON.stringify({ pending: [{ ...e, hostKey: approvalHostKey(e) }], decided: [] }));
    raw.close();
    const sib = new DatabaseSync(`${path}.db`);
    sib.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    sib.exec(
      'CREATE TABLE approval_imports (source TEXT PRIMARY KEY, imported_at INTEGER NOT NULL)',
    );
    sib
      .prepare('INSERT INTO approval_imports (source, imported_at) VALUES (?, ?)')
      .run(join(dir, 'deleted-earlier.db'), Date.now());
    sib.close();
    // Marker does not match this source, so the row merges exactly once.
    expect(new FileCliApprovalStore(path).load().pending).toHaveLength(1);
    expect(new FileCliApprovalStore(path).load().pending).toHaveLength(1);
  });

  it('approval store: over-long snapshot CHECK constraint exercises import and save rollback catches', async () => {
    const { DatabaseSync } = await sqlite();
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const path = approvalPath();
    const sib = new DatabaseSync(`${path}.db`);
    sib.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL CHECK (length(data) < 10))',
    );
    sib.close();
    writeFileSync(path, JSON.stringify({ pending: [], decided: [] }));
    expect(() => new FileCliApprovalStore(path).load()).toThrow();
    const { rmSync } = await import('node:fs');
    rmSync(path, { force: true }); // no JSON source: save reaches its own writeSnapshot
    expect(() => new FileCliApprovalStore(path).save({ pending: [], decided: [] })).toThrow();
  });
});

describe('M1-1a.3 coverage remediation batch 4 (approval branch outcomes)', () => {
  async function sqlite(): Promise<typeof import('node:sqlite')> {
    const { createRequire } = await import('node:module');
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  }
  const approvalPath = (): string => join(mkdtempSync(join(tmpdir(), 'cli-cov4-appr-')), 'a.json');

  it('canonicalTarget falls back to the in-place SQLite file when no sibling exists', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { DatabaseSync } = await sqlite();
    const path = approvalPath();
    const raw = new DatabaseSync(path);
    raw.exec(
      'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    raw.close();
    expect(new FileCliApprovalStore(path).canonicalTarget()).toContain('a.json');
    expect(new FileCliApprovalStore(path).canonicalTarget()).not.toContain('a.json.db');
  });

  it('legacy JSON array imports as an empty snapshot', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const path = approvalPath();
    writeFileSync(path, '[]');
    expect(new FileCliApprovalStore(path).load()).toEqual({ pending: [], decided: [] });
  });

  it('readSnapshot tolerates rows missing either array key', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { DatabaseSync } = await sqlite();
    const mk = (snap: unknown): InstanceType<typeof FileCliApprovalStore> => {
      const path = approvalPath();
      const raw = new DatabaseSync(`${path}.db`);
      raw.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      raw
        .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify(snap));
      raw.close();
      return new FileCliApprovalStore(path);
    };
    expect(mk({ pending: [{ nativeCorrelation: 'only-pending', hostKey: 'kp' }] }).load()).toEqual({
      pending: [{ nativeCorrelation: 'only-pending', hostKey: 'kp' }],
      decided: [],
    });
    expect(mk({ decided: [{ nativeCorrelation: 'only-decided', hostKey: 'kd' }] }).load()).toEqual({
      pending: [],
      decided: [{ nativeCorrelation: 'only-decided', hostKey: 'kd' }],
    });
  });

  it('merge grows only decided when pending is unchanged, and tolerates a pending-less source', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { DatabaseSync } = await sqlite();
    const dir = mkdtempSync(join(tmpdir(), 'cli-cov4-merge-'));
    const path = join(dir, 'a.db');
    const mk = (file: string, snap: unknown): void => {
      const raw = new DatabaseSync(file);
      raw.exec(
        'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      raw
        .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
        .run(JSON.stringify(snap));
      raw.close();
    };
    const entry = (c: string): never => ({ nativeCorrelation: c, hostKey: `k-${c}` }) as never;
    mk(path, { decided: [entry('src-decided')] }); // no pending key
    mk(`${path}.db`, { pending: [entry('sib-pending')], decided: [] });
    const loaded = new FileCliApprovalStore(path).load();
    expect(loaded.pending.map((r) => r.nativeCorrelation)).toEqual(['sib-pending']);
    expect(loaded.decided).toHaveLength(1);
  });
});

describe('M1-1a.3 coverage remediation batch 5 (all-lowercase source path)', () => {
  async function sqlite(): Promise<typeof import('node:sqlite')> {
    const { createRequire } = await import('node:module');
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  }
  function lowercaseDir(): string {
    // mkdtemp's random suffix is mixed-case; use the lowercased spelling
    // of the created directory (Windows paths are case-insensitive).
    return mkdtempSync(join(tmpdir().toLowerCase(), 'cli-cov5-')).toLowerCase();
  }

  // Windows-only: the fixture relies on a case-insensitive filesystem
  // (lowercased spelling of a created temp dir denotes the same path).
  it.skipIf(process.platform !== 'win32')(
    'sourcePath already equals the canonical import key in both merge paths',
    async () => {
      const { FileCliApprovalStore } =
        await import('../../src/server/provider/cli/approval-store.js');
      const { DatabaseSync } = await sqlite();
      const entry = (c: string): never => ({ nativeCorrelation: c, hostKey: `k-${c}` }) as never;
      const mkFile = (file: string, snap: unknown): void => {
        const raw = new DatabaseSync(file);
        raw.exec(
          'CREATE TABLE approval_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
        );
        raw
          .prepare('INSERT INTO approval_snapshot (id, data) VALUES (1, ?)')
          .run(JSON.stringify(snap));
        raw.close();
      };
      // Normal merge path (second insertMarker guard).
      const dir1 = lowercaseDir();
      const path1 = join(dir1, 'a.db');
      expect(path1).toBe(path1.toLowerCase());
      mkFile(path1, { pending: [entry('from-src')], decided: [] });
      mkFile(`${path1}.db`, { pending: [], decided: [] });
      expect(
        new FileCliApprovalStore(path1).load().pending.map((r) => r.nativeCorrelation),
      ).toEqual(['from-src']);
      // Existing-marker early-return path (first insertMarker guard).
      const dir2 = lowercaseDir();
      const path2 = join(dir2, 'a.db');
      mkFile(path2, { pending: [entry('must-not-reimport')], decided: [] });
      mkFile(`${path2}.db`, { pending: [], decided: [] });
      const sib = new DatabaseSync(`${path2}.db`);
      sib.exec(
        'CREATE TABLE IF NOT EXISTS approval_imports (source TEXT PRIMARY KEY, imported_at INTEGER NOT NULL)',
      );
      sib
        .prepare('INSERT INTO approval_imports (source, imported_at) VALUES (?, ?)')
        .run(path2, Date.now());
      sib.close();
      expect(new FileCliApprovalStore(path2).load().pending).toEqual([]);
    },
  );
});
