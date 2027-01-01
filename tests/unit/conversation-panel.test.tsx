/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ConversationPanel } from '../../src/client/ConversationPanel.js';
import * as api from '../../src/client/conversation-api.js';

import * as attachmentsApi from '../../src/client/attachments-api.js';
import * as prefsApi from '../../src/client/preferences-api.js';
vi.mock('../../src/client/preferences-api.js', () => ({ listSavedReplies: vi.fn() }));

vi.mock('../../src/client/attachments-api.js', (): Record<string, unknown> => ({
  fetchAttachments: vi.fn(),
  uploadAttachmentFile: vi.fn(),
  removeAttachment: vi.fn(),
  attachmentPreviewUrl: vi.fn(() => '/preview'),
  formatSize: (bytes: number) => `${String(bytes)} B`,
}));

vi.mock('../../src/client/conversation-api.js', async (orig) => {
  const actual = await orig<typeof import('../../src/client/conversation-api.js')>();
  return {
    ...actual,
    fetchHistory: vi.fn(),
    fetchDraft: vi.fn(),
    saveDraft: vi.fn(),
    fetchQueuedMessages: vi.fn(),
    enqueueMessage: vi.fn(),
    withdrawQueuedMessage: vi.fn(),
    discardDraft: vi.fn(),
  };
});

let container: HTMLDivElement;
let root: Root | undefined;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  vi.mocked(api.fetchDraft).mockResolvedValue({
    draft: {
      user: 'owner',
      projectId: 1,
      cardId: 2,
      purpose: 'follow-up',
      body: 'saved',
      revision: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  vi.mocked(api.fetchHistory).mockResolvedValue({
    entries: [
      {
        id: 1,
        cardId: 2,
        projectId: 1,
        seq: 1,
        kind: 'user',
        body: 'hello <script>',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    hasMore: false,
    nextBeforeSeq: null,
  });
  vi.mocked(api.fetchQueuedMessages).mockResolvedValue({
    messages: [
      {
        id: 7,
        user: 'owner',
        projectId: 1,
        cardId: 2,
        seq: 1,
        body: 'pending',
        deliveryKind: 'queued',
        status: 'queued',
        clientIntent: 'q1',
        draftPurpose: null,
        draftRevision: null,
        historyEntryId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        claimedAt: null,
        deliveredAt: null,
      },
    ],
  });
  vi.mocked(api.enqueueMessage).mockResolvedValue({
    message: {
      id: 8,
      user: 'owner',
      projectId: 1,
      cardId: 2,
      seq: 2,
      body: 'typed',
      deliveryKind: 'queued',
      status: 'queued',
      clientIntent: 'q2',
      draftPurpose: 'follow-up',
      draftRevision: 3,
      historyEntryId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      claimedAt: null,
      deliveredAt: null,
    },
  });
  vi.mocked(api.withdrawQueuedMessage).mockResolvedValue({
    message: {
      id: 7,
      user: 'owner',
      projectId: 1,
      cardId: 2,
      seq: 1,
      body: 'pending',
      deliveryKind: 'queued',
      status: 'withdrawn',
      clientIntent: 'q1',
      draftPurpose: null,
      draftRevision: null,
      historyEntryId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      claimedAt: null,
      deliveredAt: null,
    },
  });
  vi.mocked(attachmentsApi.fetchAttachments).mockResolvedValue({ attachments: [] });
  vi.mocked(attachmentsApi.uploadAttachmentFile).mockResolvedValue({
    id: 42,
    user: 'owner',
    projectId: 1,
    cardId: 2,
    displayName: 'dropped.txt',
    mediaType: 'text/plain',
    kind: 'text',
    size: 3,
    width: null,
    height: null,
    sha256: 'x',
    state: 'staged',
    createdAt: '2026-01-01T00:00:00.000Z',
    inlinePreview: true,
  });
  vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([]);
  vi.mocked(api.saveDraft).mockResolvedValue({
    draft: {
      user: 'owner',
      projectId: 1,
      cardId: 2,
      purpose: 'follow-up',
      body: 'typed',
      revision: 4,
      updatedAt: '2026-01-01T00:00:01.000Z',
    },
  });
});
afterEach(() => {
  root?.unmount();
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
describe('ConversationPanel', () => {
  it('restores durable draft, renders history as text, autosaves after pause', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('saved');
    expect(container.textContent).toContain('hello <script>');
    expect(container.querySelector('script')).toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'typed');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).toHaveBeenCalledWith(1, 2, 'follow-up', 'typed', 3);
    expect(container.textContent).toContain('Saved');
  });

  it('shows Changed elsewhere on a 409 and preserves draft on Jump to latest', async () => {
    vi.mocked(api.saveDraft).mockRejectedValueOnce(new api.ConversationApiError(409, 'conflict'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'mine');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(container.textContent).toContain('Changed elsewhere');
    const buttons = [...container.querySelectorAll('button')];
    await act(async () => {
      buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(textarea.value).toBe('mine');
  });

  it('shows an error when the draft cannot load', async () => {
    vi.mocked(api.fetchDraft).mockRejectedValueOnce(new Error('down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect(container.textContent).toContain('Could not load draft.');
  });

  it('handles null draft, history load failure, and non-409 save failure', async () => {
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({ draft: null });
    vi.mocked(api.fetchHistory).mockRejectedValueOnce(new Error('down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
    expect(container.textContent).toContain('Could not load history.');
    vi.mocked(api.saveDraft).mockRejectedValueOnce(new Error('boom'));
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'retry me');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('Unsaved');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(container.textContent).toContain('Unsaved');
  });

  it('ignores a draft that resolves after unmount', async () => {
    let resolveDraft!: (v: {
      draft: {
        user: string;
        projectId: number;
        cardId: number;
        purpose: string;
        body: string;
        revision: number;
        updatedAt: string;
      } | null;
    }) => void;
    vi.mocked(api.fetchDraft).mockReturnValueOnce(
      new Promise((res) => {
        resolveDraft = res;
      }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    root?.unmount();
    await act(async () => {
      resolveDraft({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 2,
          purpose: 'follow-up',
          body: 'late',
          revision: 9,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('ConversationPanel saved replies', () => {
  it('inserts at cursor with destination preview and undoes, without queueing', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      textarea.setSelectionRange(2, 2);
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(textarea.value).toBe('saThanks!ved');
    expect(
      container.querySelector('[data-testid="composer-insert-preview"]')?.textContent,
    ).toContain('project 1, card 2');
    expect(
      container.querySelector('[data-testid="composer-insert-preview"]')?.textContent,
    ).toContain('does not authorize');
    expect(vi.mocked(api.enqueueMessage)).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector('[data-testid="composer-undo-insert"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(textarea.value).toBe('saved');
  });
  it('invalidates undo after manual typing and after queueing', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const undoBtn = (): HTMLButtonElement =>
      container.querySelector('[data-testid="composer-undo-insert"]') as HTMLButtonElement;
    expect(undoBtn().disabled).toBe(true);
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(undoBtn().disabled).toBe(false);
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, textarea.value + ' typed');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(undoBtn().disabled).toBe(true);
    await act(async () => {
      undoBtn().click();
    });
    expect(textarea.value).toContain('typed');
    // Re-insert, then queue: undo must be cleared by successful queue.
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(undoBtn().disabled).toBe(false);
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(undoBtn().disabled).toBe(true);
  });
  it('keeps newer edits dirty when a stale autosave succeeds', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let resolveSave!: (v: Awaited<ReturnType<typeof api.saveDraft>>) => void;
    vi.mocked(api.saveDraft).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSave = res;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, 'first');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(container.textContent).toContain('Saving');
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      resolveSave({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 2,
          purpose: 'follow-up',
          body: 'first',
          revision: 4,
          updatedAt: '2026-01-01T00:00:01.000Z',
        },
      });
      await flush();
    });
    expect(textarea.value).toBe('firstThanks!');
    expect(container.textContent).toContain('Unsaved');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(vi.mocked(api.saveDraft)).toHaveBeenLastCalledWith(1, 2, 'follow-up', 'firstThanks!', 4);
  });
  it('does not let a second undo erase a manual edit between insertions', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const undoBtn = (): HTMLButtonElement =>
      container.querySelector('[data-testid="composer-undo-insert"]') as HTMLButtonElement;
    const insert = async (): Promise<void> => {
      await act(async () => {
        container
          .querySelector('[data-testid="composer-insert-5"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    };
    await insert();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, textarea.value + ' manual');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await insert();
    await act(async () => {
      undoBtn().click();
    });
    expect(textarea.value).toBe('savedThanks! manual');
    expect(undoBtn().disabled).toBe(true);
    await act(async () => {
      undoBtn().click();
    });
    expect(textarea.value).toBe('savedThanks! manual');
  });
  it('preserves the new destination draft when a stale replies load resolves last', async () => {
    let resolveA!: (v: unknown) => void;
    vi.mocked(prefsApi.listSavedReplies).mockReturnValueOnce(
      new Promise((res) => {
        resolveA = res;
      }) as never,
    );
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValueOnce([
      {
        id: 7,
        name: 'Hello',
        buttonLabel: 'Hi',
        text: 'Hello there',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'A draft',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await act(async () => {
      root!.render(createElement(ConversationPanel, { projectId: 1, cardId: 3 }));
    });
    await flush();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('saved');
    expect(container.querySelector('[data-testid="composer-insert-7"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-7"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      'savedHello there',
    );
    expect(container.querySelector('[data-testid="composer-insert-preview"]')).not.toBeNull();
    await act(async () => {
      resolveA([]);
      await flush();
    });
    expect(container.querySelector('[data-testid="composer-insert-7"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-insert-preview"]')).not.toBeNull();
    await act(async () => {
      container
        .querySelector('[data-testid="composer-undo-insert"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('saved');
    expect(container.textContent).toContain('Revision 3');
  });
  it('keeps only post-submission insertions undoable after a deferred queue', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let resolveEnqueue!: (v: Awaited<ReturnType<typeof api.enqueueMessage>>) => void;
    vi.mocked(api.enqueueMessage).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveEnqueue = res;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const undoBtn = (): HTMLButtonElement =>
      container.querySelector('[data-testid="composer-undo-insert"]') as HTMLButtonElement;
    const insert = async (): Promise<void> => {
      await act(async () => {
        container
          .querySelector('[data-testid="composer-insert-5"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    };
    await insert();
    const queuedBody = textarea.value;
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
    });
    await insert();
    expect(textarea.value).toContain('Thanks!Thanks!');
    await act(async () => {
      resolveEnqueue({
        message: {
          id: 9,
          user: 'owner',
          projectId: 1,
          cardId: 2,
          seq: 1,
          body: queuedBody,
          deliveryKind: 'queued',
          status: 'queued',
          clientIntent: 'q',
          draftPurpose: 'follow-up',
          draftRevision: 3,
          historyEntryId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          claimedAt: null,
          deliveredAt: null,
        },
      });
      await flush();
    });
    expect(container.querySelector('[data-testid="composer-insert-preview"]')).not.toBeNull();
    expect(undoBtn().disabled).toBe(false);
    await act(async () => {
      undoBtn().click();
    });
    expect(textarea.value).toBe(queuedBody);
    expect(undoBtn().disabled).toBe(true);
  });
  it('disables undo when post-submission insertions were already undone', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let resolveEnqueue!: (v: Awaited<ReturnType<typeof api.enqueueMessage>>) => void;
    vi.mocked(api.enqueueMessage).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveEnqueue = res;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const undoBtn = (): HTMLButtonElement =>
      container.querySelector('[data-testid="composer-undo-insert"]') as HTMLButtonElement;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const queuedBody = (container.querySelector('textarea') as HTMLTextAreaElement).value;
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
    });
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      undoBtn().click();
    });
    await act(async () => {
      resolveEnqueue({
        message: {
          id: 9,
          user: 'owner',
          projectId: 1,
          cardId: 2,
          seq: 1,
          body: queuedBody,
          deliveryKind: 'queued',
          status: 'queued',
          clientIntent: 'q',
          draftPurpose: 'follow-up',
          draftRevision: 3,
          historyEntryId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          claimedAt: null,
          deliveredAt: null,
        },
      });
      await flush();
    });
    expect(undoBtn().disabled).toBe(true);
  });
  it('blocks insertion while the new destination draft is still loading', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let resolveB!: (v: Awaited<ReturnType<typeof api.fetchDraft>>) => void;
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'saved',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    vi.mocked(api.fetchDraft).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveB = res;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect(container.querySelector('[data-testid="composer-insert-5"]')).not.toBeNull();
    await act(async () => {
      root!.render(createElement(ConversationPanel, { projectId: 1, cardId: 3 }));
    });
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('saved');
    await act(async () => {
      resolveB({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 3,
          purpose: 'follow-up',
          body: 'B draft',
          revision: 7,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
      await flush();
    });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('B draft');
  });
  it('keeps post-edit insertion undoable after queue success', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 5,
        name: 'Thanks',
        buttonLabel: 'Thx',
        text: 'Thanks!',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let resolveEnqueue!: (v: Awaited<ReturnType<typeof api.enqueueMessage>>) => void;
    vi.mocked(api.enqueueMessage).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveEnqueue = res;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const undoBtn = (): HTMLButtonElement =>
      container.querySelector('[data-testid="composer-undo-insert"]') as HTMLButtonElement;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const queuedBody = textarea.value;
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
    });
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, textarea.value + ' manual');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-5"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      resolveEnqueue({
        message: {
          id: 9,
          user: 'owner',
          projectId: 1,
          cardId: 2,
          seq: 1,
          body: queuedBody,
          deliveryKind: 'queued',
          status: 'queued',
          clientIntent: 'q',
          draftPurpose: 'follow-up',
          draftRevision: 3,
          historyEntryId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          claimedAt: null,
          deliveredAt: null,
        },
      });
      await flush();
    });
    expect(undoBtn().disabled).toBe(false);
    await act(async () => {
      undoBtn().click();
    });
    expect(textarea.value).toBe(queuedBody + ' manual');
    expect(undoBtn().disabled).toBe(true);
  });
  it('ignores a stale A autosave resolving after B restores', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([]);
    let resolveASave!: (v: Awaited<ReturnType<typeof api.saveDraft>>) => void;
    vi.mocked(api.saveDraft).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveASave = res;
        }),
    );
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'A draft',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, 'A edited');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(container.textContent).toContain('Saving');
    await act(async () => {
      root!.render(createElement(ConversationPanel, { projectId: 1, cardId: 3 }));
    });
    await flush();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('saved');
    await act(async () => {
      resolveASave({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 2,
          purpose: 'follow-up',
          body: 'A edited',
          revision: 99,
          updatedAt: '2026-01-01T00:00:01.000Z',
        },
      });
      await flush();
    });
    expect(container.textContent).toContain('Revision 3');
    expect(container.textContent).not.toContain('Saving');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(vi.mocked(api.saveDraft)).toHaveBeenCalledTimes(1);
    await act(async () => {
      setter.call(textarea, 'saved edit');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(vi.mocked(api.saveDraft)).toHaveBeenLastCalledWith(1, 3, 'follow-up', 'saved edit', 3);
  });
  it('ignores a replies load that resolves after unmount', async () => {
    let resolveReplies!: (v: unknown) => void;
    vi.mocked(prefsApi.listSavedReplies).mockReturnValueOnce(
      new Promise((res) => {
        resolveReplies = res;
      }) as never,
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    await act(async () => {
      root?.unmount();
    });
    await act(async () => {
      resolveReplies([]);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('textarea')).toBeNull();
  });
  it('tolerates saved-reply load failure', async () => {
    vi.mocked(prefsApi.listSavedReplies).mockRejectedValueOnce(new Error('down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('saved');
  });
});
describe('ConversationPanel queue', () => {
  it('shows pending queue and queues/withdraws via API', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect(container.textContent).toContain('pending');
    const buttons = [...container.querySelectorAll('button')];
    await act(async () => {
      buttons.find((b) => b.textContent === 'Withdraw')?.click();
      await flush();
    });
    expect(vi.mocked(api.withdrawQueuedMessage)).toHaveBeenCalledWith(1, 2, 7);
  });
});
describe('ConversationPanel queue submission', () => {
  it('queues typed draft text with purpose and revision', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'queued text');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(vi.mocked(api.enqueueMessage)).toHaveBeenCalledWith(
      1,
      2,
      'queued text',
      expect.stringContaining('queue-'),
      'follow-up',
      3,
      undefined,
    );
  });
});
describe('ConversationPanel queue/autosave race', () => {
  it('cancels pending autosave on queue and discards a draft recreated with the queued body', async () => {
    vi.mocked(api.discardDraft).mockResolvedValue({ discarded: true });
    // Second fetchDraft (queue reconciliation) reports a draft holding the
    // queued text, as if an in-flight save landed after enqueue.
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'saved',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'queued text',
        revision: 4,
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
    });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'queued text');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(vi.mocked(api.enqueueMessage)).toHaveBeenCalledWith(
      1,
      2,
      'queued text',
      expect.stringContaining('queue-'),
      'follow-up',
      3,
      undefined,
    );
    expect(vi.mocked(api.discardDraft)).toHaveBeenCalledWith(1, 2, 'follow-up');
    // Wait past the autosave interval: the cancelled timer must not save
    // an empty (or stale) draft after queuing.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(vi.mocked(api.saveDraft)).not.toHaveBeenCalledWith(
      1,
      2,
      'follow-up',
      '',
      expect.anything(),
    );
    expect(textarea.value).toBe('');
  });
});
describe('ConversationPanel queue failure paths', () => {
  it('restores unsaved state when enqueue fails and tolerates reconcile failure', async () => {
    vi.mocked(api.enqueueMessage).mockRejectedValueOnce(new Error('down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'keep me');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(textarea.value).toBe('keep me');
    expect(container.textContent).toContain('Could not queue message.');
    // Now enqueue succeeds but reconcile fetchDraft fails: queue still loads.
    vi.mocked(api.fetchDraft).mockRejectedValueOnce(new Error('down'));
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(textarea.value).toBe('');
  });
});
describe('ConversationPanel queue reconcile mismatch', () => {
  it('preserves a newer draft whose body differs from the queued text', async () => {
    vi.mocked(api.discardDraft).mockResolvedValue({ discarded: true });
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'saved',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'newer typing',
        revision: 4,
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
    });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'queued text');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    expect(vi.mocked(api.discardDraft)).not.toHaveBeenCalled();
  });
});
describe('ConversationPanel stale autosave', () => {
  it('ignores an autosave that resolves after queue submission took ownership', async () => {
    let resolveSave: (value: Awaited<ReturnType<typeof api.saveDraft>>) => void = () => undefined;
    vi.mocked(api.saveDraft).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'in-flight');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(container.textContent).toContain('Saving');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
      await flush();
    });
    await act(async () => {
      resolveSave({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 2,
          purpose: 'follow-up',
          body: 'in-flight',
          revision: 4,
          updatedAt: '2026-01-01T00:00:01.000Z',
        },
      });
      await flush();
    });
    expect(textarea.value).toBe('');
    expect(container.textContent).not.toContain('Saved');
  });
});
describe('ConversationPanel typing while enqueue pending', () => {
  it('preserves newer text typed while enqueue is pending', async () => {
    let resolveEnqueue: (value: Awaited<ReturnType<typeof api.enqueueMessage>>) => void = () =>
      undefined;
    vi.mocked(api.enqueueMessage).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEnqueue = resolve;
        }),
    );
    vi.mocked(api.fetchDraft).mockResolvedValueOnce({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'original',
        revision: 3,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    const type = async (v: string): Promise<void> => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        setter.call(textarea, v);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type('original');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Queue follow-up')
        ?.click();
    });
    await type('newer typing');
    await act(async () => {
      resolveEnqueue({
        message: {
          id: 9,
          user: 'owner',
          projectId: 1,
          cardId: 2,
          seq: 1,
          body: 'original',
          deliveryKind: 'queued',
          status: 'queued',
          clientIntent: 'q',
          draftPurpose: 'follow-up',
          draftRevision: 3,
          historyEntryId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          claimedAt: null,
          deliveredAt: null,
        },
      });
      await flush();
    });
    expect(vi.mocked(api.enqueueMessage)).toHaveBeenCalledWith(
      1,
      2,
      'original',
      expect.stringContaining('queue-'),
      'follow-up',
      3,
      undefined,
    );
    expect(textarea.value).toBe('newer typing');
    expect(vi.mocked(api.discardDraft)).not.toHaveBeenCalled();
  });

  it('uploads dropped files and submits attachment-only queues with confirmation', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const file = new File(['abc'], 'dropped.txt', { type: 'text/plain' });
    await act(async () => {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.assign(drop, { dataTransfer: { files: [file] } });
      textarea.dispatchEvent(drop);
    });
    await flush();
    expect(attachmentsApi.uploadAttachmentFile).toHaveBeenCalledWith(1, 2, file);
    expect(container.textContent).toContain('dropped.txt');
    vi.mocked(api.enqueueMessage).mockResolvedValue({
      message: {
        id: 9,
        user: 'owner',
        projectId: 1,
        cardId: 2,
        seq: 3,
        body: 'attachment brief',
        deliveryKind: 'queued',
        status: 'queued',
        clientIntent: 'q3',
        draftPurpose: 'follow-up',
        draftRevision: null,
        historyEntryId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        claimedAt: null,
        deliveredAt: null,
      },
      requiresConfirmation: true,
    } as never);
    const queueBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Queue follow-up',
    )!;
    expect(queueBtn.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      queueBtn.click();
    });
    await flush();
    expect(api.enqueueMessage).toHaveBeenCalledWith(
      1,
      2,
      'saved',
      expect.any(String),
      'follow-up',
      expect.any(Number),
      [42],
    );
    expect(container.textContent).toContain('Attachment-only submission queued');
  });

  it('keeps rendering when attachment loading fails', async () => {
    vi.mocked(attachmentsApi.fetchAttachments).mockRejectedValue(new Error('down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect(container.textContent).toContain('Conversation');
  });

  it('pastes files, tolerates drag-over, and reports non-Error upload failures', async () => {
    vi.mocked(attachmentsApi.uploadAttachmentFile).mockRejectedValueOnce('boom');
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    expect(attachmentsApi.fetchAttachments).toHaveBeenCalledWith(1, 2);
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const file = new File(['x'], 'pasted.txt', { type: 'text/plain' });
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.assign(paste, { clipboardData: { files: [file] } });
      textarea.dispatchEvent(paste);
    });
    await flush();
    expect(container.textContent).toContain('Upload failed.');
    await act(async () => {
      textarea.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
    });
  });

  it('surfaces withdraw and enqueue failures', async () => {
    vi.mocked(api.withdrawQueuedMessage).mockRejectedValue(new Error('nope'));
    vi.mocked(api.enqueueMessage).mockRejectedValue(new Error('queue down'));
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const withdrawBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Withdraw',
    )!;
    await act(async () => {
      withdrawBtn.click();
    });
    await flush();
    expect(container.textContent).toContain('Could not withdraw queued message.');
    const queueBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Queue follow-up',
    )!;
    await act(async () => {
      queueBtn.click();
    });
    await flush();
    expect(container.textContent).toContain('Could not queue message.');
  });

  it('ignores a late draft response after unmount', async () => {
    let resolveDraft!: (v: unknown) => void;
    vi.mocked(api.fetchDraft).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveDraft = resolve;
      }) as never,
    );
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await act(async () => {
      root?.unmount();
    });
    resolveDraft({
      draft: {
        user: 'owner',
        projectId: 1,
        cardId: 2,
        purpose: 'follow-up',
        body: 'late',
        revision: 9,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await flush();
    expect(container.textContent).not.toContain('Could not load draft.');
  });

  it('pastes without clipboard data are a no-op', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2 }));
    });
    await flush();
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      textarea.dispatchEvent(new Event('paste', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(attachmentsApi.uploadAttachmentFile).not.toHaveBeenCalled();
  });
  it('S12: pending draft survives unmount inside autosave window via Board-held initialDraft', async () => {
    const onDraftChange = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2, onDraftChange }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, 'typed-in-window');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Unmount before the 500ms autosave fires (archived refresh), then
    // remount after restore with the Board-held pending draft.
    const pending = onDraftChange.mock.calls.at(-1)?.[0] as string | undefined;
    expect(pending).toBe('typed-in-window');
    act(() => root!.unmount());
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(ConversationPanel, {
          projectId: 1,
          cardId: 2,
          initialDraft: pending,
          onDraftChange,
        }),
      );
    });
    await flush();
    expect(container.querySelector('textarea')!.value).toBe('typed-in-window');
  });
  it('S12: matching pending revision resumes autosave and retires on acknowledgement', async () => {
    const onDraftSaved = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(ConversationPanel, {
          projectId: 1,
          cardId: 2,
          initialDraft: 'typed-in-window',
          initialDraftRevision: 3,
          onDraftSaved,
        }),
      );
    });
    await flush();
    expect(container.querySelector('textarea')!.value).toBe('typed-in-window');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).toHaveBeenCalledWith(1, 2, 'follow-up', 'typed-in-window', 3);
    expect(onDraftSaved).toHaveBeenCalledWith('typed-in-window', 4);
  });
  it('S12: mismatched pending revision keeps text, shows conflict, never autosaves', async () => {
    vi.mocked(api.saveDraft).mockClear();
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(ConversationPanel, {
          projectId: 1,
          cardId: 2,
          initialDraft: 'typed-in-window',
          initialDraftRevision: 4,
        }),
      );
    });
    await flush();
    expect(container.querySelector('textarea')!.value).toBe('typed-in-window');
    expect(container.textContent).toContain('Changed elsewhere');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).not.toHaveBeenCalled();
  });
  it('S12: after a mismatch, typing/insert/queue never save against the newer revision', async () => {
    vi.mocked(api.saveDraft).mockClear();
    vi.mocked(prefsApi.listSavedReplies).mockResolvedValue([
      {
        id: 1,
        name: 'thanks',
        text: 'Thanks!',
        buttonLabel: 'Thanks',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const onDraftChange = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(ConversationPanel, {
          projectId: 1,
          cardId: 2,
          initialDraft: 'typed-in-window',
          initialDraftRevision: 4,
          onDraftChange,
        }),
      );
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, 'typed-in-window!');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector('[data-testid="composer-insert-1"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Changed elsewhere');
    // Queue is gated too, and pending reports keep the local base 4.
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Queue follow-up')!
        .click();
    });
    expect(api.enqueueMessage).not.toHaveBeenCalled();
    expect(onDraftChange).toHaveBeenLastCalledWith(expect.stringContaining('typed-in-window!'), 4);
    // Undo of an insertion made while conflicted stays conflicted.
    await act(async () => {
      container
        .querySelector('[data-testid="composer-undo-insert"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.textContent).toContain('Changed elsewhere');
    expect(api.saveDraft).not.toHaveBeenCalled();
    // Explicit reconciliation adopts the durable draft.
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Use latest draft')!
        .click();
    });
    await flush();
    expect(textarea.value).toBe('saved');
  });
  it('S12: dependent edit during a deferred save is re-saved at the acknowledged revision', async () => {
    let resolveSave!: (v: Awaited<ReturnType<typeof api.saveDraft>>) => void;
    vi.mocked(api.saveDraft).mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<typeof api.saveDraft>>>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onDraftSaved = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2, onDraftSaved }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, 'first');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).toHaveBeenLastCalledWith(1, 2, 'follow-up', 'first', 3);
    await act(async () => {
      setter.call(textarea, 'first + newer');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      resolveSave({
        draft: {
          user: 'owner',
          projectId: 1,
          cardId: 2,
          purpose: 'follow-up',
          body: 'first',
          revision: 4,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(onDraftSaved).toHaveBeenCalledWith('first', 4);
    expect(api.saveDraft).toHaveBeenLastCalledWith(1, 2, 'follow-up', 'first + newer', 4);
  });
  it('S12: typing during a deferred queue restarts from revision 0', async () => {
    let resolveEnqueue!: (v: Awaited<ReturnType<typeof api.enqueueMessage>>) => void;
    vi.mocked(api.enqueueMessage).mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<typeof api.enqueueMessage>>>((resolve) => {
          resolveEnqueue = resolve;
        }),
    );
    const onDraftSaved = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(ConversationPanel, { projectId: 1, cardId: 2, onDraftSaved }));
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(textarea, 'queued');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Queue follow-up')!
        .click();
    });
    await act(async () => {
      setter.call(textarea, 'queued + newer');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      resolveEnqueue({
        message: {
          id: 1,
          cardId: 2,
          projectId: 1,
          seq: 1,
          status: 'queued',
          body: 'queued',
          purpose: 'follow-up',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      } as unknown as Awaited<ReturnType<typeof api.enqueueMessage>>);
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(onDraftSaved).toHaveBeenCalledWith('queued', 0);
    expect(textarea.value).toBe('queued + newer');
    expect(container.textContent).toContain('Revision 0');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650));
    });
    expect(api.saveDraft).toHaveBeenLastCalledWith(1, 2, 'follow-up', 'queued + newer', 0);
  });
});
