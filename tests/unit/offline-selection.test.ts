/**
 * R3 offline mode in CLI provider selection: external adapters are
 * unavailable (explicit denial), LiteLLM remains permitted, and no
 * silent fallback to an external CLI occurs.
 */
import { describe, expect, it } from 'vitest';
import {
  selectProvider,
  selectProviderForTask,
  ProviderSelectionError,
} from '../../src/server/provider/cli/selection.js';

const ready = { codex: 'ready-read-only' as const, claude: 'ready-read-only' as const };

describe('offline provider selection', () => {
  it('denies an external CLI offline even when ready', () => {
    expect(() =>
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'codex',
        probeStates: ready,
        offline: true,
      }),
    ).toThrowError(expect.objectContaining({ reason: 'local-only' }));
  });

  it('permits LiteLLM offline', () => {
    expect(
      selectProvider({
        role: 'worker',
        preset: 'local-worker',
        explicitProvider: 'litellm',
        probeStates: {},
        offline: true,
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
  });

  it('selectProviderForTask treats offline as local-only', () => {
    expect(() =>
      selectProviderForTask({
        role: 'reviewer',
        preset: 'cloud-reviewer',
        localOnly: false,
        explicitProvider: 'claude',
        probeStates: ready,
        offline: true,
      }),
    ).toThrowError(ProviderSelectionError);
    expect(
      selectProviderForTask({
        role: 'reviewer',
        preset: 'cloud-reviewer',
        localOnly: false,
        explicitProvider: 'litellm',
        probeStates: {},
        offline: true,
      }),
    ).toEqual({ kind: 'litellm', provider: 'litellm' });
  });

  it('online selection is unchanged by the offline flag being absent', () => {
    expect(
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'codex',
        probeStates: ready,
      }),
    ).toEqual({ kind: 'external', provider: 'codex' });
  });
});
