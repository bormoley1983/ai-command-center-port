/**
 * F5-5 slice 6 — retention panel component tests (jsdom).
 *
 * The user-facing contract: the setting + the retain-by-default note; the
 * preview (scope line, affected categories, exclusions WITH reasons); the
 * confirmation showing the previewed scope; cancellation issuing NO
 * request; the success summary; stale (409) / denied (401/403) / error
 * outcomes; pending + failed cleanup intents surfaced (partial cleanup
 * never hidden); K4 same-key retry.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  BoardApiError,
  deleteRetentionHistory,
  getRetentionSettings,
  listCleanupIntents,
  previewRetention,
  previewRetentionSurfaces,
} from '../../src/client/board-api.js';
import { RetentionPanel } from '../../src/client/RetentionPanel.js';

vi.mock('../../src/client/board-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/board-api.js')>();
  return {
    ...actual,
    getRetentionSettings: vi.fn(),
    previewRetention: vi.fn(),
    deleteRetentionHistory: vi.fn(),
    listCleanupIntents: vi.fn(),
    previewRetentionSurfaces: vi.fn(),
  };
});

const mockedSettings = vi.mocked(getRetentionSettings);
const mockedPreview = vi.mocked(previewRetention);
const mockedDelete = vi.mocked(deleteRetentionHistory);
const mockedIntents = vi.mocked(listCleanupIntents);
const mockedSurfaces = vi.mocked(previewRetentionSurfaces);

const PROJECT_ID = 7;

function settingsFixture(): Record<string, unknown> {
  return { projectId: PROJECT_ID, retentionMode: 'retain', revision: 3 };
}

function previewFixture(): Record<string, unknown> {
  return {
    projectId: PROJECT_ID,
    generatedAt: '2026-12-15T00:00:00.000Z',
    token: 'tok-1',
    eligibleRuns: [11],
    protectedRuns: [12],
    inProgressRuns: [13],
    affected: { runs: 1, events: 2, reviewer_invocations: 1 },
    excluded: [
      { category: 'in_progress_runs', count: 1, reason: 'non-terminal runs are never in scope' },
      { category: 'protected_runs', count: 1, reason: 'preserved records reference them' },
    ],
  };
}

function intentFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 5,
    projectId: PROJECT_ID,
    token: 'tok-1',
    status: 'pending',
    attempts: 0,
    lastError: null,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
  mockedSettings.mockResolvedValue({ retention: settingsFixture() } as never);
  mockedIntents.mockResolvedValue({ intents: [] } as never);
  mockedSurfaces.mockResolvedValue({
    preview: { projectId: PROJECT_ID, held: ['conversation_entries'], affected: {}, excluded: [] },
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function textOf(testId: string): string {
  const el = container.querySelector(`[data-testid="${testId}"]`);
  return el === null ? '' : (el.textContent ?? '');
}

function countOf(testId: string): number {
  return container.querySelectorAll(`[data-testid="${testId}"]`).length;
}

function calls0(mock: { mock: { calls: unknown[][] } }): number {
  const first = mock.mock.calls[0];
  return first === undefined ? -1 : (first[0] as number);
}

function button(testId: string): HTMLButtonElement {
  const el = container.querySelector(`[data-testid="${testId}"]`);
  if (!(el instanceof HTMLButtonElement)) {
    throw new Error(`button ${testId} not found`);
  }
  return el;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    button(testId).click();
  });
  await flush();
}

async function renderPanel(): Promise<void> {
  act(() => {
    root.render(createElement(RetentionPanel, { projectId: PROJECT_ID }));
  });
  await flush();
}

describe('RetentionPanel — settings and preview', () => {
  it('shows the setting and the retain-by-default contract', async () => {
    await renderPanel();
    expect(mockedSettings).toHaveBeenCalledWith(PROJECT_ID);
    expect(textOf('retention-mode')).toContain('retain');
    expect(textOf('retention-mode')).toContain('retained indefinitely by default');
    expect(textOf('retention-mode')).toContain('explicit, previewed action');
  });

  it('renders the preview scope, affected categories, and exclusions WITH reasons', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    await renderPanel();
    await click('retention-preview-button');
    expect(mockedPreview).toHaveBeenCalledWith(PROJECT_ID);
    expect(textOf('preview-scope')).toContain('Deletable runs: 1');
    expect(textOf('preview-scope')).toContain('Protected runs: 1');
    expect(textOf('preview-scope')).toContain('In progress: 1');
    expect(textOf('preview-affected')).toContain('runs: 1');
    expect(textOf('preview-affected')).toContain('reviewer_invocations: 1');
    expect(countOf('excluded-in_progress_runs')).toBe(1);
    expect(textOf('excluded-in_progress_runs')).toContain('never in scope');
    expect(textOf('excluded-protected_runs')).toContain('preserved records reference them');
  });

  it('surfaces a preview failure', async () => {
    mockedPreview.mockRejectedValue(new Error('preview exploded') as never);
    await renderPanel();
    await click('retention-preview-button');
    expect(textOf('retention-preview-error')).toContain('preview exploded');
    expect(countOf('retention-preview')).toBe(0);
  });

  it('ignores a rejected cleanup status request from the previous project', async () => {
    let rejectPrevious = (_error: Error): void => {};
    mockedIntents.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPrevious = reject;
        }),
    );
    await renderPanel();
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    await act(async () => {
      rejectPrevious(new Error('Cleanup status for project 7 is unavailable'));
    });

    expect(mockedIntents).toHaveBeenLastCalledWith(8);
    expect(container.textContent).not.toContain('Cleanup status for project 7 is unavailable');
  });
});

describe('RetentionPanel — confirmation lifecycle', () => {
  it('the confirmation shows the previewed scope; Cancel issues NO request', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    expect(countOf('retention-confirm')).toBe(1);
    expect(textOf('confirm-scope')).toContain('Deletable runs: 1');
    expect(textOf('confirm-scope')).toContain('SURVIVE');
    expect(textOf('confirm-scope')).toContain('ARE REMOVED');
    expect(textOf('confirm-scope')).toContain('never touched');
    await click('retention-confirm-no');
    expect(mockedDelete).not.toHaveBeenCalled();
    // The preview stays for re-confirmation.
    expect(countOf('retention-preview')).toBe(1);
    expect(countOf('retention-confirm')).toBe(0);
  });

  it('Confirm posts the preview-bound token and renders the success summary', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockResolvedValue({
      deletion: {
        projectId: PROJECT_ID,
        token: 'tok-1',
        deleted: { runs: 1, events: 2 },
        deletedRuns: [11],
        protectedRuns: [12],
        cleanupIntentId: 5,
      },
      duplicate: false,
    } as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(mockedDelete).toHaveBeenCalledTimes(1);
    const [key, projectId, token] = mockedDelete.mock.calls[0]!;
    expect(typeof key).toBe('string');
    expect((key as string).length).toBeGreaterThan(0);
    expect(projectId).toBe(PROJECT_ID);
    expect(token).toBe('tok-1');
    expect(textOf('retention-outcome')).toContain('Deleted 3 records across 2 categories');
    expect(textOf('retention-outcome')).toContain('run rows deleted: 1');
    expect(textOf('retention-outcome')).toContain('cleanup intent #5');
    expect(textOf('retention-outcome')).toContain('protected runs: 1');
    expect(textOf('retention-outcome')).toContain(
      'eligible child records of protected runs were removed',
    );
    // The preview is discarded (the scope changed) and the status reloaded.
    expect(countOf('retention-preview')).toBe(0);
    expect(mockedIntents).toHaveBeenCalledTimes(2); // initial + post-deletion
  });

  it('a stale confirmation (409) is visible and the preview is discarded', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockRejectedValue(
      new BoardApiError(
        409,
        'conflict',
        'Retention confirmation is stale',
        undefined,
        false,
      ) as never,
    );
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(textOf('retention-outcome')).toContain('Confirmation is stale');
    expect(textOf('retention-outcome')).toContain('Nothing was deleted');
    expect(countOf('retention-preview')).toBe(0); // re-preview required
    expect(countOf('retention-confirm')).toBe(0);
  });

  it('a denied deletion (403) is visible', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockRejectedValue(
      new BoardApiError(403, 'forbidden', 'CSRF validation failed', undefined, false) as never,
    );
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(textOf('retention-outcome')).toContain('Deletion denied');
    expect(textOf('retention-outcome')).toContain('CSRF validation failed');
  });

  it('a retry re-sends the SAME idempotency key (K4)', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockRejectedValue(new Error('network hiccup') as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    // The disabled busy actions release keyboard focus in browsers.
    button('retention-confirm-no').blur();
    await click('retention-confirm-yes'); // fails -> error outcome, confirm stays open
    expect(textOf('retention-outcome')).toContain('network hiccup');
    expect(document.activeElement).toBe(button('retention-confirm-no'));
    expect(countOf('retention-confirm')).toBe(1); // still confirming — retry available
    mockedDelete.mockResolvedValue({
      deletion: {
        projectId: PROJECT_ID,
        token: 'tok-1',
        deleted: {},
        deletedRuns: [],
        protectedRuns: [],
        cleanupIntentId: 9,
      },
      duplicate: true,
    } as never);
    await click('retention-confirm-yes');
    expect(mockedDelete).toHaveBeenCalledTimes(2);
    expect(mockedDelete.mock.calls[0]![0]).toBe(mockedDelete.mock.calls[1]![0]); // SAME key
    expect(textOf('retention-outcome')).toContain('cleanup intent #9');
  });
});

describe('RetentionPanel — round-1 review regressions (P1/P2)', () => {
  it("the success message reports actual effects when only a protected run's children were removed (P1)", async () => {
    mockedPreview.mockResolvedValue({
      preview: {
        ...previewFixture(),
        eligibleRuns: [12],
        protectedRuns: [12],
        affected: { runs: 0, events: 4 },
      },
    } as never);
    mockedDelete.mockResolvedValue({
      deletion: {
        projectId: PROJECT_ID,
        token: 'tok-1',
        deleted: { events: 4 },
        deletedRuns: [],
        protectedRuns: [12],
        cleanupIntentId: 7,
      },
      duplicate: false,
    } as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    // The actual effects — NOT "0 deleted" while child history was removed.
    expect(textOf('retention-outcome')).toContain('Deleted 4 records across 1 categories');
    expect(textOf('retention-outcome')).toContain('run rows deleted: 0');
    expect(textOf('retention-outcome')).toContain('protected runs: 1');
    expect(textOf('retention-outcome')).toContain(
      'eligible child records of protected runs were removed',
    );
  });

  it('discards a late preview when the project selection moved on (P2)', async () => {
    const release: { fn: ((value: unknown) => void) | null } = { fn: null };
    mockedPreview.mockReturnValue(
      new Promise((resolve) => {
        release.fn = resolve;
      }) as never,
    );
    // Render for project 7 and start a preview (pending).
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    await act(async () => {
      button('retention-preview-button').click();
    });
    expect(calls0(mockedPreview)).toBe(7);

    // The selection moves to project 8 while the preview is pending.
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    // The new project's own settings load.
    expect(textOf('retention-mode')).toContain('retain');
    expect(calls0(mockedPreview)).toBe(7); // no preview auto-fires for 8

    // The OLD preview resolves late — it must be discarded.
    await act(async () => {
      release.fn?.({ preview: previewFixture() });
    });
    await flush();
    // The new panel shows only ITS OWN state: no stale preview/scope.
    expect(countOf('retention-preview')).toBe(0);
    expect(countOf('retention-confirm')).toBe(0);
  });

  it('discards a late deletion outcome when the project selection moved on (P2)', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    const release: { fn: ((value: unknown) => void) | null } = { fn: null };
    mockedDelete.mockReturnValue(
      new Promise((resolve) => {
        release.fn = resolve;
      }) as never,
    );
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await act(async () => {
      button('retention-confirm-yes').click(); // in flight
    });
    // The selection moves to project 8 mid-deletion.
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    // The old deletion resolves late — its outcome must NOT land on 8's panel.
    await act(async () => {
      release.fn?.({
        deletion: {
          projectId: 7,
          token: 'tok-1',
          deleted: { runs: 1 },
          deletedRuns: [11],
          protectedRuns: [],
          cleanupIntentId: 5,
        },
        duplicate: false,
      });
    });
    await flush();
    expect(countOf('retention-outcome')).toBe(0);
    expect(countOf('retention-preview')).toBe(0);
  });
});

describe('RetentionPanel — A -> B -> A selection generation (round-2 P2)', () => {
  it("discards the FIRST visit's late preview after A -> B -> A", async () => {
    const release: { fn: ((value: unknown) => void) | null } = { fn: null };
    mockedPreview.mockReturnValue(
      new Promise((resolve) => {
        release.fn = resolve;
      }) as never,
    );
    // Visit 1 (project 7): start a preview — it stays pending.
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    await act(async () => {
      button('retention-preview-button').click();
    });
    // A -> B -> A: the selection moves to 8 and BACK to 7 (the instance
    // is reused; the project is 7 again — an ID comparison would accept
    // the first visit's response; the generation must not).
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    // The FIRST visit's preview resolves late — it must NOT overwrite the
    // second visit's panel state.
    await act(async () => {
      release.fn?.({ preview: previewFixture() });
    });
    await flush();
    expect(countOf('retention-preview')).toBe(0);
    expect(countOf('retention-confirm')).toBe(0);
    // The second visit's OWN preview still works (a fresh request).
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    await click('retention-preview-button');
    expect(countOf('retention-preview')).toBe(1);
    expect(textOf('preview-scope')).toContain('Deletable runs: 1');
  });

  it("discards the FIRST visit's late deletion outcome after A -> B -> A", async () => {
    // Visit 1's deletion stays pending; visit 2's resolves with its own
    // intent id — the late visit-1 response must not replace it.
    const release: { fn: ((value: unknown) => void) | null } = { fn: null };
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release.fn = resolve;
        }) as never,
      )
      .mockResolvedValue({
        deletion: {
          projectId: PROJECT_ID,
          token: 'tok-1',
          deleted: { runs: 2, events: 1 },
          deletedRuns: [21, 22],
          protectedRuns: [],
          cleanupIntentId: 42,
        },
        duplicate: false,
      } as never);
    // Visit 1 (project 7): preview -> confirm (pending).
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await act(async () => {
      button('retention-confirm-yes').click(); // in flight (visit 1)
    });
    // A -> B -> A.
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    // Visit 2: its own preview -> confirm (resolves with ITS intent).
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(textOf('retention-outcome')).toContain('cleanup intent #42');
    // The FIRST visit's deletion resolves late — visit 2's outcome must
    // stand (no replacement, no cleared preview).
    await act(async () => {
      release.fn?.({
        deletion: {
          projectId: 7,
          token: 'tok-1',
          deleted: { runs: 9 },
          deletedRuns: [99],
          protectedRuns: [],
          cleanupIntentId: 1,
        },
        duplicate: false,
      });
    });
    await flush();
    expect(textOf('retention-outcome')).toContain('cleanup intent #42');
    expect(textOf('retention-outcome')).not.toContain('cleanup intent #1');
  });
});

describe('RetentionPanel — project-scoped cleanup status (round-3 P2)', () => {
  it("clears the previous project's cleanup status on selection change (pending AND failed)", async () => {
    // A's intents load (call 1); B's request (call 2) stays pending, then
    // FAILS.
    const rejectHolder: { fn: ((err: unknown) => void) | null } = { fn: null };
    mockedIntents
      .mockResolvedValueOnce({ intents: [intentFixture({ id: 5 })] } as never)
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectHolder.fn = reject;
        }) as never,
      );
    // Visit A: its intents load.
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 7 }));
    });
    await flush();
    expect(countOf('cleanup-intent')).toBe(1);
    // Switch to B: B's status request is pending — A's status must be
    // ABSENT (not displayed while pending).
    act(() => {
      root.render(createElement(RetentionPanel, { projectId: 8 }));
    });
    await flush();
    expect(countOf('cleanup-intent')).toBe(0);
    expect(countOf('cleanup-status-error')).toBe(0);
    // B's request FAILS — A's intents must stay absent alongside the error.
    await act(async () => {
      rejectHolder.fn?.(new Error('B status offline'));
    });
    await flush();
    expect(countOf('cleanup-intent')).toBe(0);
    expect(textOf('cleanup-status-error')).toContain('B status offline');
  });
});

describe('RetentionPanel — defensive payloads and guards', () => {
  it('a malformed preview payload renders the unavailable error', async () => {
    mockedPreview.mockResolvedValue({} as never);
    await renderPanel();
    await click('retention-preview-button');
    expect(textOf('retention-preview-error')).toContain('Preview unavailable');
    expect(countOf('retention-preview')).toBe(0);
  });

  it('a non-Error preview rejection falls back to the generic message', async () => {
    mockedPreview.mockRejectedValue('boom' as never);
    await renderPanel();
    await click('retention-preview-button');
    expect(textOf('retention-preview-error')).toContain('Preview unavailable');
  });

  it('a malformed deletion payload renders the deletion-failed outcome', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockResolvedValue({} as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(textOf('retention-outcome')).toContain('Deletion failed');
  });

  it('a non-Error deletion rejection falls back to the generic message', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    mockedDelete.mockRejectedValue('offline' as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes');
    expect(textOf('retention-outcome')).toContain('Deletion failed');
  });

  it('a preview without the runs count still renders the scope line', async () => {
    mockedPreview.mockResolvedValue({
      preview: { ...previewFixture(), affected: { events: 2 } },
    } as never);
    await renderPanel();
    await click('retention-preview-button');
    expect(textOf('preview-scope')).toContain('Deletable runs: 0');
  });

  it('prevents a second preview from racing the scope of an open confirmation', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    expect(button('retention-preview-button').disabled).toBe(true);
    await click('retention-preview-button');
    expect(mockedPreview).toHaveBeenCalledTimes(1);
    await click('retention-confirm-no');
    expect(button('retention-preview-button').disabled).toBe(false);
  });

  it('blocks deletion of the old scope while refreshing the preview', async () => {
    mockedPreview.mockResolvedValueOnce({ preview: previewFixture() } as never);
    await renderPanel();
    await click('retention-preview-button');
    mockedPreview.mockReturnValueOnce(new Promise(() => {}) as never);
    await click('retention-preview-button');
    expect(button('retention-delete-button').disabled).toBe(true);
    await click('retention-delete-button');
    expect(countOf('retention-confirm')).toBe(0);
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  it('a double confirm while a deletion is in flight issues ONE request', async () => {
    mockedPreview.mockResolvedValue({ preview: previewFixture() } as never);
    const release: { fn: ((value: unknown) => void) | null } = { fn: null };
    mockedDelete.mockReturnValue(
      new Promise((resolve) => {
        release.fn = resolve;
      }) as never,
    );
    await renderPanel();
    await click('retention-preview-button');
    await click('retention-delete-button');
    await click('retention-confirm-yes'); // in flight
    const elsewhere = document.createElement('button');
    container.before(elsewhere);
    elsewhere.focus();
    await click('retention-confirm-yes'); // guarded — no second request
    expect(mockedDelete).toHaveBeenCalledTimes(1);
    release.fn?.({
      deletion: {
        projectId: PROJECT_ID,
        token: 'tok-1',
        deleted: {},
        deletedRuns: [],
        protectedRuns: [],
        cleanupIntentId: 1,
      },
      duplicate: false,
    });
    await flush();
    expect(textOf('retention-outcome')).toContain('Deleted 0 records across 0 categories');
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});

describe('RetentionPanel — cleanup status (partial cleanup visibility)', () => {
  it('shows the explicit empty state', async () => {
    await renderPanel();
    expect(textOf('cleanup-intents-empty')).toContain('No cleanup work pending');
  });

  it('surfaces a cleanup-status load error', async () => {
    mockedIntents.mockRejectedValue(new Error('status offline') as never);
    await renderPanel();
    expect(textOf('cleanup-status-error')).toContain('status offline');
  });

  it('surfaces pending AND failed intents with attempts and last error', async () => {
    mockedIntents.mockResolvedValue({
      intents: [
        intentFixture({
          id: 6,
          status: 'failed',
          attempts: 5,
          lastError: 'artifact cleanup failed',
        }),
        intentFixture({ id: 5, status: 'pending', attempts: 1 }),
      ],
    } as never);
    await renderPanel();
    expect(countOf('cleanup-intent')).toBe(2);
    const rows = Array.from(container.querySelectorAll('[data-testid="cleanup-intent"]')).map(
      (row) => row.textContent ?? '',
    );
    expect(rows.join('\n')).toContain('Intent #6: failed (attempts: 5)');
    expect(rows.join('\n')).toContain('last error: artifact cleanup failed');
    expect(rows.join('\n')).toContain('Intent #5: pending (attempts: 1)');
  });
});

describe('RetentionPanel hold availability and refresh', () => {
  it('shows unavailable (not no-hold) when the surfaces preview rejects', async () => {
    mockedSurfaces.mockRejectedValue(new Error('surfaces down'));
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('unavailable');
  });
  it('refreshes hold information on the navigation event', async () => {
    mockedSurfaces.mockResolvedValue({
      preview: { projectId: PROJECT_ID, held: [], affected: {}, excluded: [] },
    } as never);
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('No active retention holds');
    mockedSurfaces.mockResolvedValue({
      preview: {
        projectId: PROJECT_ID,
        held: ['conversation_entries'],
        affected: {},
        excluded: [],
      },
    } as never);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('retention-holds-refresh', { detail: PROJECT_ID }));
    });
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('conversation_entries');
  });
});

describe('RetentionPanel active holds (S16 destination)', () => {
  it('renders the active hold surfaces and the no-hold state', async () => {
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('conversation_entries');
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    mockedSurfaces.mockResolvedValue({
      preview: { projectId: PROJECT_ID, held: [], affected: {}, excluded: [] },
    } as never);
    // Re-render with same project does not reload; verify no-hold text via fresh mount:
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('No active retention holds');
  });
});

describe('RetentionPanel out-of-order hold reads', () => {
  it('a refreshed hold survives an older empty preview resolving last', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    mockedSurfaces.mockImplementation(
      () =>
        new Promise((res) => {
          resolvers.push(res as (v: unknown) => void);
        }),
    );
    await act(async () => root.render(createElement(RetentionPanel, { projectId: PROJECT_ID })));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('retention-holds-refresh', { detail: PROJECT_ID }));
    });
    await act(async () => {
      resolvers[1]({
        preview: {
          projectId: PROJECT_ID,
          held: ['conversation_entries'],
          affected: {},
          excluded: [],
        },
      });
    });
    await flush();
    await act(async () => {
      resolvers[0]({ preview: { projectId: PROJECT_ID, held: [], affected: {}, excluded: [] } });
    });
    await flush();
    expect(
      container.querySelector('[data-testid="retention-held-surfaces"]')?.textContent,
    ).toContain('conversation_entries');
  });
});
