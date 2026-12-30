/*
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  attachmentPreviewUrl,
  fetchAttachments,
  formatSize,
  removeAttachment,
  uploadAttachmentFile,
} from '../../src/client/attachments-api.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = '';
});

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Bad Request',
    json: async () => body,
  } as Response;
}

describe('attachments-api', () => {
  it('fetches, removes and builds preview URLs', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ attachments: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchAttachments(1, 2)).resolves.toEqual({ attachments: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/cards/2/attachments?projectId=1',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    await removeAttachment(1, 2, 9);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/cards/2/attachments/9?projectId=1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(attachmentPreviewUrl(1, 2, 9)).toBe('/api/v1/cards/2/attachments/9?projectId=1');
  });

  it('uploads a file and surfaces server messages and unreachable errors', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'a.txt', { type: 'text/plain' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ attachment: { id: 7 } }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Too large' }, false, 413))
      .mockRejectedValueOnce(new TypeError('offline'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(uploadAttachmentFile(1, 2, file)).resolves.toEqual({ id: 7 });
    await expect(uploadAttachmentFile(1, 2, file)).rejects.toThrow('Too large');
    await expect(uploadAttachmentFile(1, 2, file)).rejects.toThrow('offline');
  });

  it('falls back to statusText when the error body is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 500,
            statusText: 'Boom',
            json: async () => {
              throw new Error('not json');
            },
          }) as unknown as Response,
      ),
    );
    await expect(fetchAttachments(1, 2)).rejects.toThrow('Boom');
  });

  it('formats byte sizes across ranges', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(1023)).toBe('1023 B');
    expect(formatSize(1024)).toBe('1.0 KiB');
    expect(formatSize(1024 * 1024)).toBe('1.0 MiB');
  });

  it('falls back to statusText when error body lacks a message, and handles empty file type', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 400,
            statusText: 'Nope',
            json: async () => ({}),
          }) as unknown as Response,
      ),
    );
    await expect(fetchAttachments(1, 2)).rejects.toThrow('Nope');
    const file = new File(['x'], 'blob.bin', { type: '' });
    await expect(uploadAttachmentFile(1, 2, file)).rejects.toThrow('Nope');
    const call = vi.mocked(globalThis.fetch).mock.calls.at(-1) as [string, RequestInit];
    expect(call[0]).toContain('mediaType=application%2Foctet-stream');
  });

  it('reports unreachable when fetch itself fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('down');
      }),
    );
    await expect(fetchAttachments(1, 2)).rejects.toThrow('Server unreachable.');
  });
});
