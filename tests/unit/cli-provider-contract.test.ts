import { existsSync, mkdtempSync, unlinkSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
    await adapter.finish(started);
    await adapter.finish(started);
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
    // Persisted before any reply: file exists immediately after record.
    expect(existsSync(storePath)).toBe(true);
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
    const originalSave = store.save.bind(store);
    const ledger = new CliApprovalLedger(store);
    store.save = (): never => {
      throw new Error('disk full');
    };
    expect(() => ledger.record(approval)).toThrow(/disk full/);
    expect(ledger.has(approvalHostKey(approval))).toBe(false);
    store.save = originalSave;
    const recorded = ledger.record(approval); // record retry succeeds
    const inv = await fake().start(startRequest());
    const ctx = { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'read-only' };
    store.save = (): never => {
      throw new Error('disk full');
    };
    expect(() => ledger.decide(recorded.hostKey, ctx)).toThrow(/disk full/);
    expect(new FileCliApprovalStore(path).load().decided).toHaveLength(0);
    store.save = originalSave;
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

it('recovers an aged empty lock (crash between create and owner write) and refuses a live-owner lock', async () => {
  process.env.CLI_APPROVAL_FS_LOCK = '1';
  const { FileCliApprovalStore } = await import('../../src/server/provider/cli/approval-store.js');
  const { writeFileSync, utimesSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cli-empty-lock-'));
  const path = join(dir, 'a.json');
  const ledger = new CliApprovalLedger(new FileCliApprovalStore(path));
  ledger.record({
    nativeCorrelation: 'n-1',
    invocationId: 'inv-1',
    sessionId: 'sess-1',
    runRevision: 'rev-1',
    policy: 'read-only',
    action: 'read',
    target: 'src/read.ts',
  });
  const past = new Date(Date.now() - 10000);
  writeFileSync(`${path}.lock`, '');
  utimesSync(`${path}.lock`, past, past);
  expect(() =>
    new CliApprovalLedger(new FileCliApprovalStore(path)).record({
      nativeCorrelation: 'n-2',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    }),
  ).not.toThrow();
  writeFileSync(`${path}.lock`, `${process.pid}\n${Date.now()}`);
  utimesSync(`${path}.lock`, past, past);
  expect(() =>
    new CliApprovalLedger(new FileCliApprovalStore(path)).record({
      nativeCorrelation: 'n-3',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    }),
  ).toThrow(/locked/);
});

it('recovers an aged empty guard (crash between guard create and write)', async () => {
  const { FileCliApprovalStore } = await import('../../src/server/provider/cli/approval-store.js');
  const { writeFileSync, utimesSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cli-orphan-guard-'));
  const path = join(dir, 'a.json');
  const past = new Date(Date.now() - 10000);
  writeFileSync(`${path}.lock.guard`, '');
  utimesSync(`${path}.lock.guard`, past, past);
  expect(() =>
    new CliApprovalLedger(new FileCliApprovalStore(path)).record({
      nativeCorrelation: 'n-guard',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    }),
  ).not.toThrow();
});

it('does not strand a canonical claim when a fresh empty guard blocks commit', async () => {
  process.env.CLI_APPROVAL_FS_LOCK = '1';
  const { FileCliApprovalStore } = await import('../../src/server/provider/cli/approval-store.js');
  const { writeFileSync, existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cli-fresh-guard-'));
  const path = join(dir, 'a.json');
  writeFileSync(`${path}.lock.guard`, ''); // unaged orphan: commit must fail closed
  expect(() =>
    new CliApprovalLedger(new FileCliApprovalStore(path)).record({
      nativeCorrelation: 'n-fresh',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    }),
  ).toThrow();
  expect(existsSync(`${path}.lock`)).toBe(false);
  // After the orphan ages, a retry succeeds.
  const { utimesSync } = await import('node:fs');
  const past = new Date(Date.now() - 10000);
  utimesSync(`${path}.lock.guard`, past, past);
  expect(() =>
    new CliApprovalLedger(new FileCliApprovalStore(path)).record({
      nativeCorrelation: 'n-fresh-2',
      invocationId: 'inv-1',
      sessionId: 'sess-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: 'src/read.ts',
    }),
  ).not.toThrow();
});

describe('approval-store lock ownership (review 01147fd8)', () => {
  beforeAll(() => {
    process.env.CLI_APPROVAL_FS_LOCK = '1';
  });
  afterAll(() => {
    delete process.env.CLI_APPROVAL_FS_LOCK;
  });
  it('leaves a replacement owner lock intact when ownership is lost after write', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { writeFileSync, readFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-lock-replace-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    expect(() =>
      store.withTransaction((snap) => [snap.pending.length, false] as const, {
        afterLockWrite: (lockPath) => {
          writeFileSync(lockPath, 'contender\n1');
        },
      }),
    ).toThrow(/ownership lost/);
    expect(readFileSync(`${path}.lock`, 'utf-8')).toBe('contender\n1');
  });

  it('does not commit or publish when ownership is lost before commit', async () => {
    const { FileCliApprovalStore } =
      await import('../../src/server/provider/cli/approval-store.js');
    const { writeFileSync, readFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-lock-commit-'));
    const path = join(dir, 'a.json');
    const store = new FileCliApprovalStore(path);
    expect(() =>
      store.withTransaction(
        (snap) => {
          snap.pending.push({
            hostKey: 'n-x:inv-1:rev-1',
            nativeCorrelation: 'n-x',
            invocationId: 'inv-1',
            sessionId: 'sess-1',
            runRevision: 'rev-1',
            policy: 'read-only',
            action: 'read',
            target: 'src/a.ts',
          });
          return [true, true] as const;
        },
        {
          beforeCommit: (lockPath) => {
            writeFileSync(lockPath, 'contender\n1');
          },
        },
      ),
    ).toThrow(/ownership lost/);
    expect(readFileSync(`${path}.lock`, 'utf-8')).toBe('contender\n1');
    expect(store.load().pending).toHaveLength(0);
    unlinkSync(`${path}.lock`);
    const ok = store.withTransaction((snap) => [snap.pending.length, false] as const);
    expect(ok.result).toBe(0);
  });
});

it('failed-acquisition cleanup leaves a replacement lock intact (afterOwnershipReadback)', async () => {
  process.env.CLI_APPROVAL_FS_LOCK = '1';
  const { FileCliApprovalStore } = await import('../../src/server/provider/cli/approval-store.js');
  const { writeFileSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cli-lock-catch-'));
  const path = join(dir, 'a.json');
  const store = new FileCliApprovalStore(path);
  expect(() =>
    store.withTransaction(() => [0, false] as const, {
      afterOwnershipReadback: (lockPath) => {
        writeFileSync(lockPath, 'contender\n1');
      },
    }),
  ).toThrow(/ownership lost/);
  expect(readFileSync(`${path}.lock`, 'utf-8')).toBe('contender\n1');
});

it('hard-link claim excludes a concurrent writer while held; live lock not reclaimed', async () => {
  process.env.CLI_APPROVAL_FS_LOCK = '1';
  const { FileCliApprovalStore } = await import('../../src/server/provider/cli/approval-store.js');
  const { writeFileSync, utimesSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cli-claim-'));
  const path = join(dir, 'a.json');
  const store = new FileCliApprovalStore(path);
  let innerThrew = false;
  const out = store.withTransaction((snap) => [snap.pending.length, false] as const, {
    afterLockWrite: () => {
      try {
        new FileCliApprovalStore(path).withTransaction(() => [0, false] as const);
      } catch {
        innerThrew = true;
      }
    },
  });
  expect(out.result).toBe(0);
  expect(innerThrew).toBe(true);
  // Aged lock naming a live pid is never reclaimed.
  writeFileSync(`${path}.lock`, `${process.pid}\n${Date.now()}`);
  const past = new Date(Date.now() - 10000);
  utimesSync(`${path}.lock`, past, past);
  expect(() => store.withTransaction(() => [0, false] as const)).toThrow(/locked/);
  expect(readFileSync(`${path}.lock`, 'utf-8').startsWith(String(process.pid))).toBe(true);
});
