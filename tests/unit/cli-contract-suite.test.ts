import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';
import { FakeCliProviderAdapter } from '../../src/server/provider/cli/fake.js';
import { checkAssignment, describeRoleAssignment } from '../../src/server/provider/cli/roles.js';
import {
  ProviderSelectionError,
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
  return (options: {
    probeState?: CliProbeState;
    frames?: string[];
    durable?: boolean;
  }): ContractSuiteFactory => {
    const dir = mkdtempSync(join(tmpdir(), `cli-contract-${provider}-`));
    const adapter = new FakeCliProviderAdapter(provider, {
      probeState: options.probeState ?? 'ready-read-only',
      binaryVersion: '1.2.3',
      profile: 'read-only',
      frames: options.frames,
      ...(options.durable
        ? {
            intentStorePath: join(dir, 'intent.json'),
            approvalStorePath: join(dir, 'approvals.json'),
          }
        : {}),
    });
    return { adapter, request: startRequest() };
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
    expect(assignment.destination).toContain('LiteLLM (local endpoint only');
    expect(assignment.destination).not.toContain('CLI (external');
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

  it('fails closed when a local-only assignment is started externally', async () => {
    const { assertAssignmentForStart } = await import('../../src/server/provider/cli/roles.js');
    const assignment = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', true, baseKey);
    expect(() => assertAssignmentForStart(assignment, startRequest(), 'codex')).toThrow(
      /local-only/i,
    );
    const external = describeRoleAssignment('worker', 'codex', 'cloud-reviewer', false, baseKey);
    expect(() =>
      assertAssignmentForStart(external, startRequest({ role: 'reviewer' }), 'codex'),
    ).toThrow(/role/);
    expect(() => assertAssignmentForStart(external, startRequest(), 'claude')).toThrow(/provider/);
    expect(() => assertAssignmentForStart(external, startRequest(), 'codex')).not.toThrow();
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
    ).map(providerStatusView);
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
});
