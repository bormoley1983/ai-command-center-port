import { describe, expect, it } from 'vitest';
import {
  CliApprovalLedger,
  assertLaunchable,
  type CliStartRequest,
} from '../../src/server/provider/cli/adapter.js';
import {
  CliCapabilityEvidenceStore,
  capabilityKeyHash,
  isCompatibleVersion,
  type CliCapabilityKey,
} from '../../src/server/provider/cli/capability.js';
import { FakeCliProviderAdapter } from '../../src/server/provider/cli/fake.js';
import { boundFrame, redactSecrets } from '../../src/server/provider/cli/redaction.js';
import {
  UntrustedExecutableError,
  resolveExecutable,
  trustedHostConfigFromEnv,
} from '../../src/server/provider/cli/resolver.js';

const baseKey: CliCapabilityKey = {
  provider: 'codex',
  binaryIdentity: 'C:\\tools\\codex.exe',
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
    ...overrides,
  };
}

describe('capability keys and evidence invalidation', () => {
  it('hash changes when any relevant field changes', () => {
    const base = capabilityKeyHash(baseKey);
    expect(capabilityKeyHash({ ...baseKey, binaryVersion: '1.2.4' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, os: 'linux' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, effectiveProfile: 'permissive' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, provider: 'claude' })).not.toBe(base);
    expect(capabilityKeyHash({ ...baseKey, binaryIdentity: 'C:\\other\\codex.exe' })).not.toBe(
      base,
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
  it('resolves only absolute host-configured paths', () => {
    expect(resolveExecutable('codex', { codex: 'C:\\tools\\codex.exe' })).toBe(
      'C:\\tools\\codex.exe',
    );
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
    ).toEqual({ codex: 'C:\\tools\\codex.exe' });
  });
});

describe('fake adapter lifecycle', () => {
  it('emits host-sequenced, invocation-scoped normalized events with redacted output', async () => {
    const fake = new FakeCliProviderAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
      frames: ['token=secret-value hello', 'Bearer abc.def.ghi'],
    });
    const invocation = await fake.start(startRequest());
    expect(invocation.events.map((e) => e.hostSeq)).toEqual([1, 2, 3, 4]);
    expect(
      invocation.events.every((e) => e.invocationId === 'inv-1' && e.sessionId === 'sess-1'),
    ).toBe(true);
    const output = invocation.events.filter((e) => e.kind === 'output');
    expect(JSON.stringify(output)).not.toContain('secret-value');
    expect(JSON.stringify(output)).not.toContain('abc.def.ghi');
    expect(output[0]!.payload.text).toContain('[REDACTED]');
  });

  it('cancel appends an interrupted host event and marks the invocation', async () => {
    const fake = new FakeCliProviderAdapter('claude', {
      probeState: 'ready-read-only',
      binaryVersion: '2.0.0',
      profile: 'read-only',
    });
    const invocation = await fake.start(startRequest());
    await fake.cancel(invocation);
    expect(invocation.cancelled).toBe(true);
    expect(invocation.events.at(-1)!.kind).toBe('interrupted');
  });

  it('local-only tasks and non-read-only profiles fail closed before launch', async () => {
    const fake = new FakeCliProviderAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    await expect(fake.start(startRequest({ localOnly: true }))).rejects.toThrow(/Local-only/);
    expect(() => assertLaunchable(startRequest({ profile: 'permissive' }))).toThrow(
      /Unsupported CLI profile/,
    );
  });

  it('probe states are distinct and probe reports the capability key', async () => {
    for (const state of [
      'missing-installation',
      'incompatible-version',
      'unverified-authentication',
      'authentication-failure',
      'ready-read-only',
    ] as const) {
      const fake = new FakeCliProviderAdapter('codex', {
        probeState: state,
        binaryVersion: '1.2.3',
        profile: 'read-only',
      });
      const result = await fake.probe();
      expect(result.state).toBe(state);
      expect(result.key.binaryVersion).toBe('1.2.3');
    }
  });
});

describe('approval ledger', () => {
  it('duplicate input yields one host decision', async () => {
    const ledger = new CliApprovalLedger();
    const approval = {
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read' as const,
    };
    ledger.record(approval);
    expect(ledger.decide('inv-1::n-1::rev-1', 'rev-1', 'read-only')).toEqual({ kind: 'approved' });
    expect(ledger.decide('inv-1::n-1::rev-1', 'rev-1', 'read-only')).toEqual({ kind: 'duplicate' });
  });

  it('stale revisions are refused', () => {
    const ledger = new CliApprovalLedger();
    ledger.record({
      nativeCorrelation: 'n-1',
      invocationId: 'inv-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
    });
    expect(ledger.decide('inv-1::n-1::rev-1', 'rev-2', 'read-only')).toEqual({ kind: 'stale' });
  });

  it('write/shell under read-only are denied without escalation', () => {
    const ledger = new CliApprovalLedger();
    ledger.record({
      nativeCorrelation: 'n-2',
      invocationId: 'inv-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'write',
      target: 'file.ts',
    });
    expect(ledger.decide('inv-1::n-2::rev-1', 'rev-1', 'read-only')).toEqual({
      kind: 'denied-out-of-scope',
    });
  });

  it('fake adapter decision mirrors the ledger rules', async () => {
    const fake = new FakeCliProviderAdapter('claude', {
      probeState: 'ready-read-only',
      binaryVersion: '2.0.0',
      profile: 'read-only',
    });
    const approval = {
      nativeCorrelation: 'n-9',
      invocationId: 'inv-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'shell' as const,
    };
    expect(await fake.respondDecision(approval)).toEqual({ kind: 'denied-out-of-scope' });
    expect(await fake.respondDecision(approval)).toEqual({ kind: 'duplicate' });
  });
});

describe('redaction', () => {
  it('masks bearer, key assignments and token-shaped strings', () => {
    expect(redactSecrets('Bearer abc')).toContain('[REDACTED]');
    expect(redactSecrets('api_key=xyz')).toContain('[REDACTED]');
    expect(redactSecrets('sk-abcdefghij')).toContain('[REDACTED]');
  });

  it('bounds frames', () => {
    const frame = boundFrame('x'.repeat(5000));
    expect(frame).toContain('[truncated]');
    expect(frame.length).toBeLessThan(5000);
  });
});
