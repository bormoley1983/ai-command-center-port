/*
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { AttachmentList } from '../../src/client/AttachmentList.js';
import { formatSize, type ComposerAttachment } from '../../src/client/attachments-api.js';

const att = (over: Partial<ComposerAttachment> = {}): ComposerAttachment => ({
  id: 5, user: 'owner', projectId: 1, cardId: 2, displayName: 'pic.png', mediaType: 'image/png',
  kind: 'image', size: 1536, width: 2, height: 3, sha256: 'x', state: 'staged',
  createdAt: '2026-01-01T00:00:00.000Z', inlinePreview: true, uploadState: 'ready', ...over,
});
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('AttachmentList', () => {
  it('formats sizes and shows name, type, size, state, preview and remove control', async () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(2048)).toBe('2.0 KiB');
    expect(formatSize(2 * 1024 * 1024)).toBe('2.0 MiB');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(createElement(AttachmentList, { projectId: 1, cardId: 2, attachments: [att()], onChange: vi.fn(), onError: vi.fn() })); });
    expect(container.textContent).toContain('pic.png');
    expect(container.textContent).toContain('image/png');
    expect(container.textContent).toContain('1.5 KiB');
    expect(container.querySelector('img')?.getAttribute('src')).toContain('/attachments/5');
    expect(container.querySelector('button')?.textContent).toBe('Attach file');
    const removeBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Remove');
    expect(removeBtn).toBeTruthy();
    await act(async () => { root.render(createElement(AttachmentList, { projectId: 1, cardId: 2, attachments: [att({ kind: 'unknown', mediaType: 'application/octet-stream', inlinePreview: false })], onChange: vi.fn(), onError: vi.fn() })); });
    expect(container.textContent).toContain('Preview unavailable for this format');
  });
});
