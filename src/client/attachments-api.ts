import { readCsrfToken } from './auth.js';
import { ConversationApiError } from './conversation-api.js';

export interface AttachmentRecord {
  id: number;
  user: string;
  projectId: number;
  cardId: number;
  displayName: string;
  mediaType: string;
  kind: 'text' | 'image' | 'unknown';
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  state: 'staged' | 'attached' | 'removed';
  createdAt: string;
  inlinePreview: boolean;
}
export type UploadState = 'uploading' | 'ready' | 'error';
export interface ComposerAttachment extends AttachmentRecord {
  uploadState: UploadState;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    throw new ConversationApiError(0, 'Server unreachable.');
  }
  if (!response.ok) {
    let message = response.statusText;
    try {
      message = ((await response.json()) as { message?: string }).message ?? message;
    } catch {
      /* keep */
    }
    throw new ConversationApiError(response.status, message);
  }
  return (await response.json()) as T;
}
export function fetchAttachments(
  projectId: number,
  cardId: number,
): Promise<{ attachments: AttachmentRecord[] }> {
  return request(`/api/v1/cards/${String(cardId)}/attachments?projectId=${String(projectId)}`);
}
export async function uploadAttachmentFile(
  projectId: number,
  cardId: number,
  file: File,
): Promise<AttachmentRecord> {
  const bytes = await file.arrayBuffer();
  const response = await fetch(
    `/api/v1/cards/${String(cardId)}/attachments?projectId=${String(projectId)}&name=${encodeURIComponent(file.name)}&mediaType=${encodeURIComponent(file.type || 'application/octet-stream')}`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/octet-stream',
        'x-csrf-token': readCsrfToken() ?? '',
      },
      body: bytes,
    },
  );
  if (!response.ok) {
    let message = response.statusText;
    try {
      message = ((await response.json()) as { message?: string }).message ?? message;
    } catch {
      /* keep */
    }
    throw new ConversationApiError(response.status, message);
  }
  return ((await response.json()) as { attachment: AttachmentRecord }).attachment;
}
export function removeAttachment(
  projectId: number,
  cardId: number,
  attachmentId: number,
): Promise<{ attachment: AttachmentRecord }> {
  return request(
    `/api/v1/cards/${String(cardId)}/attachments/${String(attachmentId)}?projectId=${String(projectId)}`,
    {
      method: 'DELETE',
      headers: { 'x-csrf-token': readCsrfToken() ?? '' },
    },
  );
}
export function attachmentPreviewUrl(
  projectId: number,
  cardId: number,
  attachmentId: number,
): string {
  return `/api/v1/cards/${String(cardId)}/attachments/${String(attachmentId)}?projectId=${String(projectId)}`;
}
export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
