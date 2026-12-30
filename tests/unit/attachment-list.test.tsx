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
  id: 5,
  user: 'owner',
  projectId: 1,
  cardId: 2,
  displayName: 'pic.png',
  mediaType: 'image/png',
  kind: 'image',
  size: 1536,
  width: 2,
  height: 3,
  sha256: 'x',
  state: 'staged',
  createdAt: '2026-01-01T00:00:00.000Z',
  inlinePreview: true,
  uploadState: 'ready',
  ...over,
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('AttachmentList', () => {
  it('formats sizes and shows name, type, size, state, preview and remove control', async () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(2048)).toBe('2.0 KiB');
    expect(formatSize(2 * 1024 * 1024)).toBe('2.0 MiB');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [att()],
          onChange: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('pic.png');
    expect(container.textContent).toContain('image/png');
    expect(container.textContent).toContain('1.5 KiB');
    expect(container.querySelector('img')?.getAttribute('src')).toContain('/attachments/5');
    expect(container.querySelector('button')?.textContent).toBe('Attach file');
    const removeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Remove',
    );
    expect(removeBtn).toBeTruthy();
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [
            att({ kind: 'unknown', mediaType: 'application/octet-stream', inlinePreview: false }),
          ],
          onChange: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('Preview unavailable for this format');
  });

  it('shows text previews and uploading state', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [
            att({ kind: 'text', mediaType: 'text/plain', inlinePreview: true }),
            att({ id: 6, displayName: 'up.png', uploadState: 'uploading' }),
          ],
          onChange: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    expect(container.textContent).toContain('Text preview available');
    expect(container.textContent).toContain('Uploading');
  });

  it('uploads via the file chooser and reports failures, and removes files', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ attachment: { ...att(), id: 42, displayName: 'new.txt' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        statusText: 'Too large',
        json: async () => ({ message: 'Too large' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachment: att() }) });
    vi.stubGlobal('fetch', fetchMock);
    const onChange = vi.fn();
    const onError = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [],
          onChange,
          onError,
        }),
      );
    });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['x'], 'new.txt', { type: 'text/plain' });
    const setFiles = (f: File): void => {
      Object.defineProperty(input, 'files', {
        value: { 0: f, length: 1, item: (i: number) => (i === 0 ? f : null) },
        configurable: true,
      });
    };
    await act(async () => {
      setFiles(file);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalled();
    // Second upload fails: optimistic row is dropped and onError fires.
    await act(async () => {
      setFiles(file);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onError).toHaveBeenCalledWith('Too large');
    // Remove succeeds via fetch.
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [att()],
          onChange,
          onError,
        }),
      );
    });
    const removeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Remove',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('opens chooser, tolerates null file list, uploads empty-type files, and handles remove failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ attachment: { ...att(), id: 77, displayName: 'blob.bin' } }),
      })
      .mockRejectedValueOnce(new Error('remove failed'));
    vi.stubGlobal('fetch', fetchMock);
    const onChange = vi.fn();
    const onError = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [],
          onChange,
          onError,
        }),
      );
    });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    const attachBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Attach file',
    )!;
    await act(async () => {
      attachBtn.click();
    });
    expect(clickSpy).toHaveBeenCalled();
    // Null file list: no-op.
    await act(async () => {
      Object.defineProperty(input, 'files', { value: null, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    // Empty-type file uploads with octet-stream fallback.
    const file = new File(['x'], 'blob.bin', { type: '' });
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: { 0: file, length: 1, item: (i: number) => (i === 0 ? file : null) },
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Remove failure surfaces onError.
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [att()],
          onChange,
          onError,
        }),
      );
    });
    const removeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Remove',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(onError).toHaveBeenCalledWith('Could not remove attachment.');
  });

  it('renders ready images without dimensions and hides previews for non-inline kinds', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(AttachmentList, {
          projectId: 1,
          cardId: 2,
          attachments: [
            att({ width: null, height: null }),
            att({ id: 8, displayName: 'pic2.png', kind: 'image', inlinePreview: false }),
            att({ id: 9, displayName: 'doc.txt', kind: 'text', inlinePreview: false }),
          ],
          onChange: vi.fn(),
          onError: vi.fn(),
        }),
      );
    });
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('width')).toBeNull();
    expect(container.textContent).toContain('Preview unavailable for this format');
  });
});
