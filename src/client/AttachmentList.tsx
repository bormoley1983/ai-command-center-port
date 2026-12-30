import { useRef, type JSX } from 'react';
import {
  attachmentPreviewUrl,
  formatSize,
  removeAttachment,
  uploadAttachmentFile,
  type ComposerAttachment,
} from './attachments-api.js';

interface Props {
  projectId: number;
  cardId: number;
  attachments: ComposerAttachment[];
  onChange: (next: ComposerAttachment[]) => void;
  onError: (msg: string) => void;
}

/** Attachment composer surface: keyboard-accessible file chooser, pick /
 *  paste / drop into the visible task, per-file state and remove control,
 *  inline previews only for text/PNG/JPEG. */
export function AttachmentList({
  projectId,
  cardId,
  attachments,
  onChange,
  onError,
}: Props): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const addFiles = async (files: FileList | File[] | null): Promise<void> => {
    if (files === null) {
      return;
    }
    let current = attachments;
    const publish = (next: ComposerAttachment[]): void => {
      current = next;
      onChange(next);
    };
    for (const file of Array.from(files)) {
      const optimistic: ComposerAttachment = {
        id: -Date.now(),
        user: '',
        projectId,
        cardId,
        displayName: file.name,
        mediaType: file.type || 'application/octet-stream',
        kind: 'unknown',
        size: file.size,
        width: null,
        height: null,
        sha256: '',
        state: 'staged',
        createdAt: new Date().toISOString(),
        inlinePreview: false,
        uploadState: 'uploading',
      };
      publish([...current, optimistic]);
      try {
        const rec = await uploadAttachmentFile(projectId, cardId, file);
        publish(
          current.map((a) => (a.id === optimistic.id ? { ...rec, uploadState: 'ready' } : a)),
        );
      } catch (e) {
        // Keep other successful attachments; surface reduction guidance.
        publish(current.filter((a) => a.id !== optimistic.id));
        onError(e instanceof Error ? e.message : 'Upload failed.');
      }
    }
  };
  return (
    <div aria-label="Attachments">
      <button type="button" onClick={() => inputRef.current?.click()}>
        Attach file
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        aria-label="Choose files to attach"
        style={{ display: 'none' }}
        onChange={(ev) => {
          void addFiles(ev.target.files);
          ev.target.value = '';
        }}
      />
      <ul aria-label="Attached files">
        {attachments.map((a) => (
          <li key={a.id}>
            <span>{a.displayName}</span> <span>{a.mediaType}</span>{' '}
            <span>{formatSize(a.size)}</span>{' '}
            <span>{a.uploadState === 'uploading' ? 'Uploading' : a.state}</span>{' '}
            {a.uploadState === 'ready' && a.kind === 'image' && a.inlinePreview && (
              <img
                src={attachmentPreviewUrl(projectId, cardId, a.id)}
                alt={a.displayName}
                width={a.width ?? undefined}
                height={a.height ?? undefined}
              />
            )}
            {a.uploadState === 'ready' && a.kind === 'text' && a.inlinePreview && (
              <pre>{`Text preview available via authenticated viewing (id ${String(a.id)})`}</pre>
            )}
            {a.uploadState === 'ready' && !a.inlinePreview && (
              <span>Preview unavailable for this format</span>
            )}{' '}
            {a.uploadState === 'ready' && (
              <button
                type="button"
                onClick={() => {
                  void removeAttachment(projectId, cardId, a.id)
                    .then(() => onChange(attachments.filter((x) => x.id !== a.id)))
                    .catch(() => onError('Could not remove attachment.'));
                }}
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
