import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';
import { FakeCliProviderAdapter } from '../../src/server/provider/cli/fake.js';
import { FileCliIntentStore } from '../../src/server/provider/cli/intent-store.js';
import {
  assertAssignmentForStart,
  checkAssignment,
  classifyLiteLlmEndpoint,
  describeRoleAssignment,
  launchAssigned,
} from '../../src/server/provider/cli/roles.js';
import {
  ProviderSelectionError,
  providerAvailabilityReport,
  providerStatusView,
  selectProvider,
  selectProviderForTask,
} from '../../src/server/provider/cli/selection.js';
import type { CliCapabilityKey, CliProbeState } from '../../src/server/provider/cli/capability.js';
import {
  runCliProviderContractSuite,
  type ContractSuiteFactory,
} from '../support/cli-provider-contract-suite.js';

function startRequest(overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-contract-1',
    sessionId: 'sess-contract-1',
    runId: 'run-contract-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: ['src/read.ts'],
    ...overrides,
  };
}

function makeFactory(provider: 'codex' | 'claude') {
  // The two labels exercise genuinely different durability: codex
  // is the in-memory fake, claude always runs against durable
  // intent/approval stores regardless of the requested durability.
  return (options: {
    probeState?: CliProbeState;
    frames?: string[];
    durable?: boolean;
  }): ContractSuiteFactory => {
    const dir = mkdtempSync(join(tmpdir(), `cli-contract-${provider}-`));
    const durable = provider === 'claude' || options.durable === true;
    const adapter = new FakeCliProviderAdapter(provider, {
      probeState: options.probeState ?? 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
      frames: options.frames,
      ...(durable
        ? {
            intentStorePath: join(dir, 'intent.json'),
            approvalStorePath: join(dir, 'approvals.json'),
          }
        : {}),
    });
    return {
      adapter,
      request: startRequest(),
      ...(durable
        ? {
            inspectIntents:
              (): import('../../src/server/provider/cli/intent-store.js').OperationIntent[] => {
                const store = new FileCliIntentStore(join(dir, 'intent.json'));
                try {
                  return store.load();
                } finally {
                  store.close();
                }
              },
          }
        : {}),
    };
  };
}

runCliProviderContractSuite('fake in-memory (codex)', makeFactory('codex'));
runCliProviderContractSuite('fake durable-store (claude)', makeFactory('claude'));

const baseKey: CliCapabilityKey = {
  provider: 'codex',
  binaryIdentity: 'C:\\tools\\codex.exe@1024@1700000000000',
  binaryVersion: '1.2.3',
  os: 'win32',
  effectiveProfile: 'read-only',
};

describe('role assignment disclosure and invalidation', () => {
  it('shows the approved external destination and data disclosure', () => {
    const assignment = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', false, baseKey);
    expect(assignment.destination).toContain('codex CLI (external');
    expect(assignment.disclosure).toContain('task-context');
    expect(assignment.disclosure).toContain('workspace-reads');
    expect(assignment.disclosure).toContain('Credentials remain on the host');
  });

  it('local-only assignments disclose the local LiteLLM destination only', () => {
    const assignment = describeRoleAssignment(
      'coordinator',
      'litellm',
      'local-worker',
      true,
      baseKey,
    );
    expect(assignment.destination).toContain('LiteLLM');
    expect(assignment.destination).toContain('no external CLI launch');
    expect(assignment.destination).not.toContain('CLI (external');
    expect(assignment.disclosure).toContain('task-context');
  });

  it('derives LiteLLM destination from the configured endpoint, never assuming local', () => {
    const loopback = describeRoleAssignment('worker', 'litellm', 'local-worker', true, baseKey, {
      kind: 'litellm-loopback',
      endpoint: 'http://127.0.0.1:4000',
    });
    expect(loopback.destination).toContain('loopback endpoint http://127.0.0.1:4000');
    expect(loopback.destination).not.toContain('local');
    const remote = describeRoleAssignment('worker', 'litellm', 'local-worker', true, baseKey, {
      kind: 'litellm-remote',
      endpoint: 'https://litellm.example.com',
    });
    expect(remote.destination).toContain('remote endpoint https://litellm.example.com');
    expect(remote.destination).not.toContain('local');
    // Transport location is not upstream routing: a loopback proxy
    // with a cloud model-route claim discloses the claim, not 'local'.
    const proxy = describeRoleAssignment('worker', 'litellm', 'local-worker', true, baseKey, {
      kind: 'litellm-loopback',
      endpoint: 'http://127.0.0.1:4000',
      routeClassification: 'cloud',
    });
    expect(proxy.destination).toContain('model route claim: cloud');
    expect(proxy.destination).not.toContain('local');
    // External destinations disclose the configured endpoint when supplied.
    const external = describeRoleAssignment('reviewer', 'codex', 'cloud-reviewer', false, baseKey, {
      kind: 'external-cli',
      endpoint: 'https://codex.example.com',
    });
    expect(external.destination).toContain('configured endpoint https://codex.example.com');
    expect(classifyLiteLlmEndpoint('http://localhost:4000')).toBe('litellm-loopback');
    expect(classifyLiteLlmEndpoint('http://[::1]:4000')).toBe('litellm-loopback');
    expect(classifyLiteLlmEndpoint('https://litellm.example.com')).toBe('litellm-remote');
    expect(classifyLiteLlmEndpoint('not a url')).toBeUndefined();
  });

  it('invalidates on any change in version, role, route or capability', () => {
    const assignment = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', false, baseKey);
    const current = {
      role: 'worker' as const,
      provider: 'codex' as const,
      routeId: 'cloud-reviewer',
      key: baseKey,
    };
    expect(checkAssignment(assignment, current)).toEqual({ valid: true, invalidated: [] });
    expect(
      checkAssignment(assignment, { ...current, key: { ...baseKey, binaryVersion: '1.2.4' } })
        .invalidated,
    ).toEqual(['capability']);
    expect(checkAssignment(assignment, { ...current, role: 'reviewer' }).invalidated).toEqual([
      'role',
    ]);
    expect(
      checkAssignment(assignment, { ...current, routeId: 'local-worker' }).invalidated,
    ).toEqual(['route']);
    expect(checkAssignment(assignment, { ...current, provider: 'claude' }).invalidated).toEqual([
      'provider',
    ]);
    expect(
      checkAssignment(assignment, {
        ...current,
        role: 'reviewer',
        provider: 'claude',
        routeId: 'local-worker',
        key: { ...baseKey, os: 'linux' },
      }),
    ).toEqual({ valid: false, invalidated: ['role', 'provider', 'route', 'capability'] });
  });

  it('fails closed when a local-only assignment is started externally', () => {
    const assignment = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', true, baseKey);
    expect(() =>
      assertAssignmentForStart(assignment, startRequest(), {
        role: 'worker',
        provider: 'codex',
        routeId: 'cloud-reviewer',
        key: baseKey,
      }),
    ).toThrow(/local-only/i);
    const external = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', false, baseKey);
    const current = {
      role: 'worker' as const,
      provider: 'codex' as const,
      routeId: 'cloud-reviewer' as const,
      key: baseKey,
    };
    expect(() =>
      assertAssignmentForStart(external, startRequest({ role: 'reviewer' }), current),
    ).toThrow(/role/);
    expect(() =>
      assertAssignmentForStart(external, startRequest(), { ...current, provider: 'claude' }),
    ).toThrow(/provider/);
    expect(() => assertAssignmentForStart(external, startRequest(), current)).not.toThrow();
  });

  it('launchAssigned re-validates selection and current evidence before starting', async () => {
    const adapter = new FakeCliProviderAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    // Approve against the adapter's own probed capability key.
    const reviewerAssignment = describeRoleAssignment(
      'reviewer',
      'codex',
      'cloud-reviewer',
      false,
      (await adapter.probe()).key,
    );
    const started = await launchAssigned({
      adapter,
      assignment: reviewerAssignment,
      request: startRequest({ role: 'reviewer', invocationId: 'inv-launch-1' }),
      currentRoute: 'cloud-reviewer',
    });
    expect(started.invocation?.status).toBe('running');
    // Stale capability: the adapter itself now probes
    // incompatible-version at a bumped version; the fresh probe
    // invalidates the earlier approval before start.
    class DegradedAdapter extends FakeCliProviderAdapter {
      private probes = 0;
      override async probe(): Promise<
        import('../../src/server/provider/cli/adapter.js').CliProbeResult
      > {
        this.probes += 1;
        if (this.probes > 1) {
          return {
            state: 'incompatible-version' as const,
            key: { ...(await super.probe()).key, binaryVersion: '2.0.0' },
            detail: 'fixture: degraded after approval',
          };
        }
        return super.probe();
      }
    }
    const degraded = new DegradedAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    const approvedAgainst = describeRoleAssignment(
      'reviewer',
      'codex',
      'cloud-reviewer',
      false,
      (await degraded.probe()).key,
    );
    await expect(
      launchAssigned({
        adapter: degraded,
        assignment: approvedAgainst,
        request: startRequest({ role: 'reviewer', invocationId: 'inv-launch-2' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/unavailable|invalidated/);
    const workerAssignment = describeRoleAssignment(
      'worker',
      'codex',
      'cloud-reviewer',
      false,
      baseKey,
    );
    await expect(
      launchAssigned({
        adapter,
        assignment: workerAssignment,
        request: startRequest({ role: 'worker', invocationId: 'inv-launch-3' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/not permitted/);
    // Changed effective route invalidates before start.
    await expect(
      launchAssigned({
        adapter,
        assignment: reviewerAssignment,
        request: startRequest({ role: 'reviewer', invocationId: 'inv-launch-route' }),
        currentRoute: 'local-worker-with-cloud-assistance',
      }),
    ).rejects.toThrow(/invalidated.*route/);
    // Adapter whose provider differs from the selection never starts.
    const claudeAdapter = new FakeCliProviderAdapter('claude', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    await expect(
      launchAssigned({
        adapter: claudeAdapter,
        assignment: reviewerAssignment,
        request: startRequest({ role: 'reviewer', invocationId: 'inv-launch-wrong-adapter' }),
        currentRoute: 'cloud-reviewer',
      }),
      // The probe is bound to the adapter itself: a Codex assignment
      // probed through a Claude adapter sees no Codex evidence and
      // Adapter identity is checked before probing.
    ).rejects.toThrow(/does not match selected provider/);
    const localAssignment = describeRoleAssignment(
      'worker',
      'litellm',
      'local-worker',
      true,
      baseKey,
    );
    const local = await launchAssigned({
      adapter,
      assignment: localAssignment,
      request: startRequest({ role: 'worker', localOnly: true, invocationId: 'inv-launch-4' }),
      currentRoute: 'local-worker',
    });
    expect(local.selection).toEqual({ kind: 'litellm', provider: 'litellm' });
    expect(local.invocation).toBeUndefined();
  });
});

describe('probe-evidence registry', () => {
  it('collects only probed adapters and omits failing probes', async () => {
    const { CliProbeEvidenceRegistry, defaultCliProbeEvidence } =
      await import('../../src/server/provider/cli/probe-evidence.js');
    const registry = new CliProbeEvidenceRegistry();
    expect(await registry.collect()).toEqual({});
    registry.register(
      new FakeCliProviderAdapter('codex', {
        probeState: 'ready-read-only',
        binaryVersion: '1.2.3',
        profile: 'read-only',
      }),
    );
    registry.register(
      new FakeCliProviderAdapter('claude', {
        probeState: 'incompatible-version',
        binaryVersion: '9.9.9',
        profile: 'read-only',
      }),
    );
    expect(await registry.collect()).toEqual({
      codex: 'ready-read-only',
      claude: 'incompatible-version',
    });
    class FailingAdapter extends FakeCliProviderAdapter {
      override async probe(): Promise<never> {
        throw new Error('probe exploded');
      }
    }
    const failing = new CliProbeEvidenceRegistry();
    failing.register(
      new FailingAdapter('codex', {
        probeState: 'ready-read-only',
        binaryVersion: '1.2.3',
        profile: 'read-only',
      }),
    );
    expect(await failing.collect()).toEqual({});
    expect(await defaultCliProbeEvidence.collect()).toEqual({});
    const { collectDefaultCliProbeEvidence } =
      await import('../../src/server/provider/cli/probe-evidence.js');
    defaultCliProbeEvidence.register(
      new FakeCliProviderAdapter('codex', {
        probeState: 'ready-read-only',
        binaryVersion: '1.2.3',
        profile: 'read-only',
      }),
    );
    expect(await collectDefaultCliProbeEvidence()).toEqual({ codex: 'ready-read-only' });
  });
});

describe('litellm assignment guard', () => {
  it('invalidates on role or route change without capability evidence', async () => {
    const { assertAssignmentForStart } = await import('../../src/server/provider/cli/roles.js');
    const assignment = describeRoleAssignment('worker', 'litellm', 'local-worker', true, baseKey);
    const current = {
      role: 'worker' as const,
      provider: 'litellm' as const,
      routeId: 'local-worker' as const,
    };
    expect(() =>
      assertAssignmentForStart(assignment, startRequest({ localOnly: true }), current),
    ).not.toThrow();
    expect(() =>
      assertAssignmentForStart(assignment, startRequest({ localOnly: true }), {
        ...current,
        role: 'reviewer',
      }),
    ).toThrow(/invalidated.*role/);
    expect(() =>
      assertAssignmentForStart(assignment, startRequest({ localOnly: true }), {
        ...current,
        routeId: 'cloud-reviewer',
      }),
    ).toThrow(/invalidated.*route/);
  });

  it('rejects a probe whose key belongs to a different provider', async () => {
    const { launchAssigned } = await import('../../src/server/provider/cli/roles.js');
    class WrongKeyAdapter extends FakeCliProviderAdapter {
      override async probe(): Promise<
        import('../../src/server/provider/cli/adapter.js').CliProbeResult
      > {
        const result = await super.probe();
        return { ...result, key: { ...result.key, provider: 'claude' as const } };
      }
    }
    const adapter = new WrongKeyAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    const assignment = describeRoleAssignment(
      'reviewer',
      'codex',
      'cloud-reviewer',
      false,
      baseKey,
    );
    await expect(
      launchAssigned({
        adapter,
        assignment,
        request: startRequest({ role: 'reviewer', invocationId: 'inv-wrong-key' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/different provider/);
  });
});

describe('launchAssigned authorization ordering', () => {
  it('never probes or starts the external adapter for a local-only task', async () => {
    const { launchAssigned } = await import('../../src/server/provider/cli/roles.js');
    class CountingAdapter extends FakeCliProviderAdapter {
      probeCalls = 0;
      startCalls = 0;
      override async probe(): Promise<
        import('../../src/server/provider/cli/adapter.js').CliProbeResult
      > {
        this.probeCalls += 1;
        return super.probe();
      }
      override async start(
        request: import('../../src/server/provider/cli/adapter.js').CliStartRequest,
      ): Promise<import('../../src/server/provider/cli/adapter.js').CliInvocation> {
        this.startCalls += 1;
        return super.start(request);
      }
    }
    const adapter = new CountingAdapter('codex', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    const assignment = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', false, baseKey);
    await expect(
      launchAssigned({
        adapter,
        assignment,
        request: startRequest({ localOnly: true, invocationId: 'inv-local-only-probe' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/local-only/i);
    expect(adapter.probeCalls).toBe(0);
    expect(adapter.startCalls).toBe(0);
    // A misrouted task is likewise refused before probing.
    await expect(
      launchAssigned({
        adapter,
        assignment,
        request: startRequest({ invocationId: 'inv-misrouted-probe' }),
        currentRoute: 'local-worker-with-cloud-assistance',
      }),
    ).rejects.toThrow(/invalidated.*route/);
    expect(adapter.probeCalls).toBe(0);
    expect(adapter.startCalls).toBe(0);
    // Matching route ID, but the preset does not permit Codex for a worker.
    const workerAssignment = describeRoleAssignment(
      'worker',
      'codex',
      'cloud-reviewer',
      false,
      baseKey,
    );
    await expect(
      launchAssigned({
        adapter,
        assignment: workerAssignment,
        request: startRequest({ invocationId: 'inv-disallowed-preset' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/not permitted/);
    expect(adapter.probeCalls).toBe(0);
    expect(adapter.startCalls).toBe(0);
    // Permitted preset, but the adapter is a different provider than selected.
    const claudeAdapter = new CountingAdapter('claude', {
      probeState: 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
    });
    const reviewerAssignment = describeRoleAssignment(
      'reviewer',
      'codex',
      'cloud-reviewer',
      false,
      baseKey,
    );
    await expect(
      launchAssigned({
        adapter: claudeAdapter,
        assignment: reviewerAssignment,
        request: startRequest({ role: 'reviewer', invocationId: 'inv-mismatched-adapter' }),
        currentRoute: 'cloud-reviewer',
      }),
    ).rejects.toThrow(/does not match selected provider/);
    expect(claudeAdapter.probeCalls).toBe(0);
    expect(claudeAdapter.startCalls).toBe(0);
  });
});

describe('explicit provider selection and availability', () => {
  const ready = { codex: 'ready-read-only' as const, claude: 'ready-read-only' as const };

  it('requires explicit selection and honors only route-permitted alternatives', () => {
    expect(() =>
      selectProvider({ role: 'worker', preset: 'local-worker', probeStates: ready }),
    ).toThrow(ProviderSelectionError);
    expect(() =>
      selectProvider({
        role: 'worker',
        preset: 'local-worker',
        explicitProvider: 'codex',
        probeStates: ready,
      }),
    ).toThrow(/not permitted/);
    expect(
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'codex',
        probeStates: ready,
      }),
    ).toEqual({ kind: 'external', provider: 'codex' });
    expect(
      selectProvider({
        role: 'reviewer',
        preset: 'cloud-reviewer',
        explicitProvider: 'litellm',
        probeStates: {},
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
  });

  it('reports unavailable providers distinctly and keeps LiteLLM usable', () => {
    try {
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'codex',
        probeStates: { codex: 'missing-installation' },
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderSelectionError);
      expect((err as ProviderSelectionError).reason).toBe('unavailable');
      expect((err as ProviderSelectionError).probeState).toBe('missing-installation');
    }
    expect(
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'litellm',
        probeStates: { codex: 'missing-installation', claude: 'incompatible-version' },
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
  });

  it('local-only tasks use LiteLLM only and reject external selection before launch', () => {
    expect(
      selectProviderForTask({
        role: 'worker',
        preset: 'cloud-reviewer',
        localOnly: true,
        probeStates: ready,
      }),
    ).toEqual({
      kind: 'litellm',
      provider: 'litellm',
    });
    expect(() =>
      selectProviderForTask({
        role: 'worker',
        preset: 'cloud-reviewer',
        localOnly: true,
        explicitProvider: 'codex',
        probeStates: ready,
      }),
    ).toThrow(/local-only/i);
    expect(
      selectProviderForTask({
        role: 'worker',
        preset: 'cloud-reviewer',
        localOnly: false,
        explicitProvider: 'litellm',
        probeStates: {},
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
  });

  it('maps every probe state to a distinct UI/API state', () => {
    const views = (
      [
        'missing-installation',
        'incompatible-version',
        'unverified-authentication',
        'authentication-failure',
        'ready-read-only',
      ] as const
    ).map((state) => providerStatusView(state));
    expect(new Set(views.map((v) => v.uiState)).size).toBe(5);
    expect(new Set(views.map((v) => v.apiState)).size).toBe(5);
    expect(views.find((v) => v.state === 'missing-installation')).toMatchObject({
      uiState: 'missing',
      available: false,
    });
    expect(views.find((v) => v.state === 'incompatible-version')).toMatchObject({
      uiState: 'incompatible',
      available: false,
    });
    expect(views.find((v) => v.state === 'ready-read-only')).toMatchObject({ available: true });
  });

  it('availability report exposes distinct states while LiteLLM stays usable', () => {
    const report = providerAvailabilityReport({
      probes: { codex: 'missing-installation', claude: 'incompatible-version' },
      litellmEndpoint: 'https://litellm.example.com',
    });
    expect(report.providers.codex.uiState).toBe('missing');
    expect(report.providers.claude.uiState).toBe('incompatible');
    expect(report.providers.codex.probed).toBe(true);
    expect(report.litellm).toEqual({
      available: true,
      destination: 'https://litellm.example.com',
      transportLocation: 'remote',
      // No operator-declared model route claim: never inferred.
      classification: 'unknown',
    });
    const claimed = providerAvailabilityReport({
      probes: { codex: 'missing-installation', claude: 'incompatible-version' },
      litellmEndpoint: 'http://127.0.0.1:4000',
      routeClassification: 'cloud',
    });
    expect(claimed.litellm.transportLocation).toBe('loopback');
    expect(claimed.litellm.classification).toBe('cloud');
    const unprobed = providerAvailabilityReport({});
    expect(unprobed.providers.codex.uiState).toBe('unprobed');
    expect(unprobed.providers.codex.probed).toBe(false);
    expect(unprobed.litellm.available).toBe(false);
    expect(unprobed.litellm.classification).toBe('unknown');
  });
});
