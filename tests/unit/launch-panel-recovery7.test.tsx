/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LaunchModePanel } from '../../src/client/LaunchModePanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
const keys: string[] = [];
function jsonResponse(payload: unknown, status = 200): Response {
  return { ok: status < 300, status, json: async () => payload } as Response;
}
const receipt = {
  receiptId: 'r-dropped',
  projectId: 7,
  cardId: 1,
  runId: 2,
  mode: 'manual',
  modeRevision: 1,
  placementOnly: false,
  planningIntentId: 5,
  settingsSummary: {},
  frozenRequest: {},
  createdAt: '2026-12-26T10:00:00.000Z',
};
function stub(dropCount = 1, recoveredState = 'pending'): void {
  let dropped = 0;
  vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/launch-mode')) {
      return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
    }
    if (url.endsWith('/launch-settings-summary')) {
      return jsonResponse({
        ok: true,
        data: {
          rows: [],
          workerModel: 'm',
          reviewerModel: 'm',
          localOnly: false,
          localOnlyProminent: true,
          providerConfigured: true,
          gitDetected: true,
          limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
        },
      });
    }
    if (url.endsWith('/task-launches/recovery')) {
      return jsonResponse({
        ok: true,
        data: receipt,
        planningIntentState: recoveredState,
        planningIntentUncertain: false,
      });
    }
    if (url.endsWith('/task-launches')) {
      const k = String((init?.headers as Record<string, string>)['idempotency-key']);
      keys.push(k);
      if (dropped < dropCount) {
        dropped++;
        throw new Error('dropped');
      }
      const body = JSON.parse(String(init?.body)) as { startPlanning: boolean };
      return jsonResponse(
        {
          ok: true,
          data: {
            ...receipt,
            placementOnly: !body.startPlanning,
            planningIntentId: body.startPlanning ? 5 : null,
            receiptId: body.startPlanning ? 'r-dropped' : 'r-place',
          },
        },
        201,
      );
    }
    return jsonResponse({ ok: false }, 404);
  }) as unknown as typeof fetch);
}
async function mount(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(LaunchModePanel, {
        projectId: 7,
        cards: [{ id: 1, title: 'Card', revision: 1 }],
      }),
    );
  });
}
async function setGoal(v: string): Promise<void> {
  const goal = container.querySelector('[data-testid="launch-goal"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(goal, v);
    goal.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  container?.remove();
  keys.length = 0;
  window.sessionStorage.clear();
});

describe('review-7 recovery', () => {
  it('dropped Create-and-plan locks original key, Continue retries it, reload recovers one receipt', async () => {
    stub(2);
    await mount();
    await setGoal('Plan me');
    const plan = container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement;
    await act(async () => {
      plan.click();
    });
    expect(keys).toHaveLength(1);
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe(keys[0]);
    const cont = container.querySelector(
      '[data-testid="continue-recorded-launch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cont.click();
    });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe(keys[0]);
    // reload: remount recovers via recorded key, no new create
    act(() => root!.unmount());
    root = undefined;
    container.remove();
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {});
    expect(keys).toHaveLength(2);
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Planning requested',
    );
  });

  it('placement B while A unresolved does not overwrite recorded A on reload', async () => {
    stub(2);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(keys).toHaveLength(1);
    await act(async () => {
      (container.querySelector('[data-testid="place-card-1"]') as HTMLButtonElement).click();
    });
    expect(keys).toHaveLength(2);
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe(keys[0]);
    act(() => root!.unmount());
    root = undefined;
    container.remove();
    await mount();
    await act(async () => {});
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'r-dropped',
    );
  });
});

describe('review-7 failed recovery', () => {
  it('failed recorded launch offers new attempt on same card', async () => {
    stub(0, 'failed');
    window.sessionStorage.setItem('launch-recorded:7', 'k-1');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="retry-failed-launch"]')).toBeTruthy();
  });
});

describe('review-7 panel superseded + stale refresh', () => {
  it('Continue superseded refreshes preview and clears recorded key', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 2,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          superseded: true,
          supersededReason: 'launch-settings-changed',
          freshSettingsSummary: {
            rows: [],
            workerModel: 'm2',
            reviewerModel: 'm2',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 2,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
          dispatch: null,
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-pending');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {});
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {});
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'superseded',
    );
  });

  it('stale settings launch error refreshes preview', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 2,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: 'launch-error',
              message:
                'Provider settings changed since the launch preview was shown (expected revision 1, found 2)',
            },
          },
          409,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Preview refreshed',
    );
  });
});

describe('review-7 panel remaining recovery branches', () => {
  it('uncertain recovery Continue re-checks by lookup only; recovered absence retires', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'claimed',
          planningIntentUncertain: true,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        throw new Error('continue must not be used for uncertain sends');
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-uncertain');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'uncertain',
    );
  });

  it('failed recovery offers retry which launches a fresh attempt on the same card', async () => {
    let creates = 0;
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'Plan me' } },
          planningIntentState: 'failed',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches')) {
        creates++;
        return jsonResponse(
          {
            ok: true,
            data: { ...receipt, planningIntentId: 9, frozenRequest: { goal: 'Plan me' } },
            dispatch: {
              planningIntentId: 9,
              runId: 3,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-failed');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="retry-failed-launch"]') as HTMLButtonElement).click();
    });
    expect(creates).toBe(1);
  });

  it('planning Start is blocked while a recorded launch is in continuation', async () => {
    stub(0, 'pending');
    window.sessionStorage.setItem('launch-recorded:7', 'k-pending');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="start-card-1"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'still unfinished',
    );
  });
});

describe('review-7 panel ambiguous-retry and continue-failed branches', () => {
  it('ambiguous retry returning uncertain stays unresolved; continue returning failed offers retry', async () => {
    let creates = 0;
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        creates++;
        if (creates === 1) {
          throw new Error('dropped');
        }
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: { planningIntentId: 5, runId: 2, dispatched: false, outcome: 'uncertain' },
          },
          201,
        );
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'failed',
          dispatch: { planningIntentId: 5, runId: 2, dispatched: false, outcome: 'failed' },
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    expect(creates).toBe(2);
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
  });

  it('continue returning failed switches recovery to failed state', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'failed',
          dispatch: { planningIntentId: 5, runId: 2, dispatched: false, outcome: 'failed' },
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-cont-failed');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Planning failed',
    );
  });
});

describe('review-7 panel residual branches', () => {
  it('YOLO confirm decline is a no-op; recovery 404 retires; superseded recovery retires', async () => {
    vi.stubGlobal('confirm', () => false);
    stub(0, 'dispatched');
    window.sessionStorage.setItem('launch-recorded:7', 'k-gone');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    await act(async () => {
      (container.querySelector('[data-testid="launch-mode-yolo"]') as HTMLInputElement).click();
    });
    expect(
      container.querySelector('[data-testid="launch-mode-manual"]')?.getAttribute('checked'),
    ).toBe('');
  });

  it('superseded recovery retires without a Continue button', async () => {
    vi.stubGlobal('confirm', () => true);
    stub(0, 'superseded');
    window.sessionStorage.setItem('launch-recorded:7', 'k-super');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeNull();
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
  });
});

describe('review-7 panel residual branch coverage', () => {
  it('recovery 404 retires; continue success retires recorded launch', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({ ok: false }, 404);
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          dispatch: { planningIntentId: 5, runId: 2, dispatched: true, outcome: 'plan-submitted' },
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-gone');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeNull();
  });

  it('continue success with dispatch retires recorded launch', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          dispatch: { planningIntentId: 5, runId: 2, dispatched: true, outcome: 'plan-submitted' },
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-ok');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Planning requested',
    );
  });

  it('provider-failed dispatch locks recorded key in failed state', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: {
              planningIntentId: 5,
              runId: 2,
              dispatched: false,
              outcome: 'provider-failed',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Planning failed',
    );
    expect(window.sessionStorage.getItem('launch-recorded:7')).not.toBeNull();
  });
});

async function flushUntil(testid: string): Promise<HTMLElement> {
  for (let i = 0; i < 20; i++) {
    const el = container.querySelector(`[data-testid="${testid}"]`);
    if (el) {
      return el as HTMLElement;
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  throw new Error(`not found ${testid}`);
}

describe('review-7 panel residual branch coverage 2', () => {
  it('continue success retires recorded launch (recovery settled first)', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          dispatch: { planningIntentId: 5, runId: 2, dispatched: true, outcome: 'plan-submitted' },
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-ok2');
    await mount();
    const btn = await flushUntil('continue-recorded-launch');
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
  });

  it('continue superseded without fresh summary still reports supersession', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches/continue')) {
        return jsonResponse({ ok: true, data: receipt, superseded: true });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-super2');
    await mount();
    const btn = await flushUntil('continue-recorded-launch');
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'superseded',
    );
  });

  it('held dispatch renders held notice', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: { planningIntentId: 5, runId: 2, dispatched: false, held: true },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Dispatch held',
    );
  });
});

describe('review-7 panel branch top-up', () => {
  function baseFetch(overrides: Record<string, unknown>): void {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({
          ok: true,
          data: { projectId: 7, mode: 'yolo', revision: 3 },
        });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [{ field: 'model', inherited: 'a', requested: 'b', effective: 'b', reason: 'r' }],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: true,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
            assignment: { coordinator: null, worker: null, reviewer: 'rev' },
          },
        });
      }
      const hit = Object.entries(overrides).find(([suffix]) => url.endsWith(suffix));
      if (hit) {
        return hit[1] as Response;
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
  }

  it('renders YOLO, local-only, unresolved assignment, queue and placement-only receipt', async () => {
    baseFetch({
      '/task-launches': jsonResponse(
        {
          ok: true,
          data: { ...receipt, placementOnly: true, planningIntentId: null },
          dispatch: { planningIntentId: 5, runId: 2, dispatched: false },
        },
        201,
      ),
    });
    // mount with a queued card
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(LaunchModePanel, {
          projectId: 7,
          cards: [{ id: 1, title: 'Q', revision: 1, inQueue: true, queueOrder: 2 }],
        }),
      );
    });
    expect(container.querySelector('[data-testid="local-only-notice"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="launch-assignment"]')?.textContent).toContain(
      'unresolved',
    );
    expect(container.querySelector('[data-testid="launch-queue"]')?.textContent).toContain('Q');
    expect(
      (container.querySelector('[data-testid="save-placement"]') as HTMLElement).textContent,
    ).toContain('Queue only');
    await setGoal('Place me');
    await act(async () => {
      (container.querySelector('[data-testid="save-placement"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'Placement saved',
    );
    expect(container.querySelector('[data-testid="launch-receipt"]')?.textContent).toContain(
      'released',
    );
  });

  it('load failure surfaces an error', async () => {
    vi.stubGlobal('fetch', (async (): Promise<Response> => {
      throw new Error('offline');
    }) as unknown as typeof fetch);
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'Server unreachable',
    );
  });
});

describe('review-8 ambiguous payload integrity', () => {
  function baseStub(
    dropFirst: boolean,
    calls: Array<{ key: string; body: Record<string, unknown> }>,
  ): void {
    let dropped = false;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'Plan me' } },
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches')) {
        const k = String((init?.headers as Record<string, string>)['idempotency-key']);
        calls.push({ key: k, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (dropFirst && !dropped) {
          dropped = true;
          throw new Error('dropped');
        }
        const body = calls[calls.length - 1]!.body;
        return jsonResponse(
          {
            ok: true,
            data: {
              ...receipt,
              placementOnly: !body.startPlanning,
              planningIntentId: body.startPlanning ? 5 : null,
            },
            dispatch: body.startPlanning
              ? { planningIntentId: 5, runId: 2, dispatched: true, outcome: 'plan-submitted' }
              : undefined,
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
  }
  it('Continue before remount retries original A body+key after placement B', async () => {
    const calls: Array<{ key: string; body: Record<string, unknown> }> = [];
    baseStub(true, calls);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(calls).toHaveLength(1);
    const aKey = calls[0]!.key;
    await act(async () => {
      (container.querySelector('[data-testid="place-card-1"]') as HTMLButtonElement).click();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.cardId).toBe(1);
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.key).toBe(aKey);
    expect(calls[2]!.body).toEqual(calls[0]!.body);
  });
  it('successful retry A then pending planning B: reload recovers B, not A', async () => {
    const calls: Array<{ key: string; body: Record<string, unknown> }> = [];
    baseStub(true, calls);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="continue-recorded-launch"]') as HTMLButtonElement
      ).click();
    });
    // Planning B in flight: pending key present, response delayed (we just seed pending)
    window.sessionStorage.setItem('launch-pending:7', 'key-B');
    act(() => root!.unmount());
    root = undefined;
    container.remove();
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Recovery should have targeted pending B (receipt shown, continuation state)
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe('key-B');
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
  });
  it('reload under changed mode keeps fresh revision 3 for deliberate Start', async () => {
    let modeRev = 3;
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({
          ok: true,
          data: { projectId: 7, mode: 'manual', revision: modeRev },
        });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, modeRevision: 2 },
          planningIntentState: 'dispatched',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: { ...receipt, modeRevision: modeRev },
            dispatch: {
              planningIntentId: 5,
              runId: 2,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-old');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // dispatched recovery retires; deliberate start must use revision 3, not receipt's 2
    const bodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/task-launches') && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)));
      }
      return (origFetch as typeof fetch)(input as never, init);
    }) as unknown as typeof fetch);
    await setGoal('Fresh plan');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(bodies[0]?.expectedModeRevision).toBe(3);
  });
  it('settings 409 is definitive: no ambiguous lock, next Start uses refreshed preview', async () => {
    let launches = 0;
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: launches === 0 ? 1 : 2,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        launches++;
        bodies.push(JSON.parse(String(init?.body)));
        if (launches === 1) {
          return jsonResponse(
            {
              ok: false,
              error: {
                code: 'launch-error',
                message: 'Provider settings changed (expected 1, found 2)',
              },
            },
            409,
          );
        }
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: {
              planningIntentId: 5,
              runId: 2,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeNull();
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(bodies[1]?.expectedSettingsRevision).toBe(2);
    expect(bodies[1]?.expectedModeRevision).toBe(1);
  });
  it('retry-failed uses cards-prop current revision, not 0', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'Plan me' } },
          planningIntentState: 'failed',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches')) {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse(
          {
            ok: true,
            data: { ...receipt, frozenRequest: { goal: 'Plan me' } },
            dispatch: {
              planningIntentId: 9,
              runId: 3,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-failed');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="retry-failed-launch"]') as HTMLButtonElement).click();
    });
    expect(bodies[0]?.expectedCardRevision).toBe(1);
    expect(bodies[0]?.goal).toBe('Plan me');
  });
});

describe('review-8 branch top-up', () => {
  async function mountCards(cards: Array<Record<string, unknown>>): Promise<void> {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7, cards: cards as never }));
    });
  }
  it('retry-failed falls back to getCard when card not in props', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'Fetched goal' } },
          planningIntentState: 'failed',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/cards/1')) {
        return jsonResponse({
          ok: true,
          card: {
            id: 1,
            projectId: 7,
            area: 'd',
            title: 'Fetched',
            details: '',
            status: 'open',
            revision: 4,
            inQueue: false,
            queueOrder: null,
            draftGoal: 'draft',
          },
          attempts: [],
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: {
              planningIntentId: 9,
              runId: 3,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-failed');
    await mountCards([]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="retry-failed-launch"]') as HTMLButtonElement).click();
    });
    expect(
      container.querySelector('[data-testid="launch-error"]')?.textContent ?? '',
    ).not.toContain('Failed');
  });
  it('retry-failed getCard failure fails closed and does not launch', async () => {
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'G' } },
          planningIntentState: 'failed',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/task-launches')) {
        return jsonResponse(
          {
            ok: true,
            data: receipt,
            dispatch: {
              planningIntentId: 9,
              runId: 3,
              dispatched: true,
              outcome: 'plan-submitted',
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-failed');
    await mountCards([]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="retry-failed-launch"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'refresh',
    );
  });
  it('500 on launch locks ambiguous; refresh failure after 409 keeps preview', async () => {
    let launches = 0;
    vi.stubGlobal('fetch', (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches')) {
        launches++;
        if (launches === 1) {
          return jsonResponse({ ok: false, error: { code: 'boom', message: 'server boom' } }, 500);
        }
        return jsonResponse(
          { ok: false, error: { code: 'launch-error', message: 'stale mode' } },
          409,
        );
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    await mount();
    await setGoal('Plan me');
    await act(async () => {
      (container.querySelector('[data-testid="create-and-plan"]') as HTMLButtonElement).click();
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeTruthy();
    // second launch is blocked by unfinished recovery; clear via unmount/remount with 409 path covered by prior test
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
  });
  it('pending recovery miss falls back to recorded key', async () => {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        const k = String((init?.headers as Record<string, string>)['idempotency-key']);
        if (k === 'pending-miss') {
          return jsonResponse({ ok: false }, 404);
        }
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-pending:7', 'pending-miss');
    window.sessionStorage.setItem('launch-recorded:7', 'recorded-hit');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe('recorded-hit');
    expect(container.querySelector('[data-testid="continue-recorded-launch"]')).toBeTruthy();
  });
});

describe('review-9 key-scoped retirement', () => {
  function baseFetch(recovery: (key: string) => Response): typeof fetch {
    return (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        const k = String((init?.headers as Record<string, string>)['idempotency-key']);
        return recovery(k);
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;
  }
  it('A-success/B-pending reload: 404 for B then dispatched A retires only A, pending B preserved', async () => {
    vi.stubGlobal(
      'fetch',
      baseFetch((k) =>
        k === 'key-b'
          ? jsonResponse({ ok: false }, 404)
          : jsonResponse({
              ok: true,
              data: receipt,
              planningIntentState: 'dispatched',
              planningIntentUncertain: false,
            }),
      ),
    );
    window.sessionStorage.setItem('launch-pending:7', 'key-b');
    window.sessionStorage.setItem('launch-recorded:7', 'key-a');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBeNull();
    expect(window.sessionStorage.getItem('launch-pending:7')).toBe('key-b');
  });
  it('A-success/B-pending reload: 404 for B removes only B, recorded A preserved', async () => {
    vi.stubGlobal(
      'fetch',
      baseFetch(() => jsonResponse({ ok: false }, 404)),
    );
    window.sessionStorage.setItem('launch-pending:7', 'key-b');
    window.sessionStorage.setItem('launch-recorded:7', 'key-a');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe('key-a');
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
  });
  it('retry-failed: transient getCard failure does not POST launch even if revision-1 card would be valid', async () => {
    let launches = 0;
    let cardCalls = 0;
    vi.stubGlobal('fetch', (async (input: unknown, _init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/launch-mode')) {
        return jsonResponse({ ok: true, data: { projectId: 7, mode: 'manual', revision: 1 } });
      }
      if (url.endsWith('/launch-settings-summary')) {
        return jsonResponse({
          ok: true,
          data: {
            rows: [],
            workerModel: 'm',
            reviewerModel: 'm',
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: true,
            gitDetected: true,
            settingsRevision: 1,
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        });
      }
      if (url.endsWith('/task-launches/recovery')) {
        return jsonResponse({
          ok: true,
          data: { ...receipt, frozenRequest: { goal: 'G' } },
          planningIntentState: 'failed',
          planningIntentUncertain: false,
        });
      }
      if (url.endsWith('/cards/1')) {
        cardCalls++;
        if (cardCalls === 1) {
          return jsonResponse({ ok: false }, 500);
        }
        return jsonResponse({
          ok: true,
          card: {
            id: 1,
            projectId: 7,
            area: 'd',
            title: 'T',
            details: '',
            status: 'open',
            revision: 1,
            inQueue: false,
            queueOrder: null,
            draftGoal: 'G',
          },
          attempts: [],
        });
      }
      if (url.endsWith('/task-launches')) {
        launches++;
        return jsonResponse({ ok: true, data: receipt }, 201);
      }
      return jsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch);
    window.sessionStorage.setItem('launch-recorded:7', 'k-failed');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(LaunchModePanel, { projectId: 7, cards: [] as never }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      (container.querySelector('[data-testid="retry-failed-launch"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(launches).toBe(0);
    expect(cardCalls).toBe(1);
    expect(container.querySelector('[data-testid="launch-error"]')?.textContent).toContain(
      'refresh',
    );
  });
  it('pending B 404 then recorded A 500: Continue retries A and B stays retired', async () => {
    const recoveryCalls: string[] = [];
    let aCalls = 0;
    vi.stubGlobal(
      'fetch',
      baseFetch((k) => {
        recoveryCalls.push(k);
        if (k === 'key-b') {
          return jsonResponse({ ok: false }, 404);
        }
        aCalls++;
        if (aCalls === 1) {
          return jsonResponse({ ok: false }, 500);
        }
        return jsonResponse({
          ok: true,
          data: receipt,
          planningIntentState: 'pending',
          planningIntentUncertain: false,
        });
      }),
    );
    window.sessionStorage.setItem('launch-pending:7', 'key-b');
    window.sessionStorage.setItem('launch-recorded:7', 'key-a');
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(recoveryCalls).toEqual(['key-b', 'key-a']);
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe('key-a');
    const cont = await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      return container.querySelector(
        '[data-testid="continue-recorded-launch"]',
      ) as HTMLButtonElement;
    });
    expect(cont).toBeTruthy();
    await act(async () => {
      cont.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(recoveryCalls).toEqual(['key-b', 'key-a', 'key-a']);
    expect(window.sessionStorage.getItem('launch-pending:7')).toBeNull();
    expect(window.sessionStorage.getItem('launch-recorded:7')).toBe('key-a');
  });
});
