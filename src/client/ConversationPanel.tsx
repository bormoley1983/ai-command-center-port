import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  ConversationApiError,
  fetchDraft,
  fetchHistory,
  saveDraft,
  fetchQueuedMessages,
  enqueueMessage,
  withdrawQueuedMessage,
  type QueuedMessage,
  type ConversationEntry,
  type DraftRecord,
} from './conversation-api.js';

export type DraftStatus = 'idle' | 'saving' | 'saved' | 'unsaved' | 'changed-elsewhere';
export const DRAFT_AUTOSAVE_MS = 500;

interface Props {
  projectId: number;
  cardId: number;
  purpose?: string;
}

export function ConversationPanel({
  projectId,
  cardId,
  purpose = 'follow-up',
}: Props): JSX.Element {
  const [entries, setEntries] = useState<ConversationEntry[]>([]);
  const [text, setText] = useState('');
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<DraftStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const revisionRef = useRef(0);
  const textRef = useRef('');

  const loadQueued = useCallback(async () => {
    try {
      setQueued((await fetchQueuedMessages(projectId, cardId)).messages ?? []);
    } catch {
      /* queue shown on next load */
    }
  }, [projectId, cardId]);
  const loadHistory = useCallback(async () => {
    try {
      setEntries((await fetchHistory(projectId, cardId)).entries ?? []);
    } catch {
      setError('Could not load history.');
    }
  }, [projectId, cardId]);

  useEffect(() => {
    // Switching project/card restores that card's durable draft; the
    // composer text is replaced only by the restored draft, never by a
    // history reload ("Jump to latest preserves a typed draft").
    let cancelled = false;
    setEntries([]);
    setStatus('idle');
    setError(null);
    void (async (): Promise<void> => {
      try {
        const { draft } = await fetchDraft(projectId, cardId, purpose);
        if (cancelled) {
          return;
        }
        const restored: DraftRecord | null = draft;
        setText(restored?.body ?? '');
        textRef.current = restored?.body ?? '';
        setRevision(restored?.revision ?? 0);
        revisionRef.current = restored?.revision ?? 0;
      } catch {
        if (!cancelled) {
          setError('Could not load draft.');
        }
      }
      await loadHistory();
      await loadQueued();
    })();
    return (): void => {
      cancelled = true;
    };
  }, [projectId, cardId, purpose, loadHistory, loadQueued]);

  useEffect(() => {
    if (status !== 'unsaved') {
      return;
    }
    const timer = setTimeout(() => {
      setStatus('saving');
      void saveDraft(projectId, cardId, purpose, textRef.current, revisionRef.current)
        .then(({ draft }) => {
          revisionRef.current = draft.revision;
          setRevision(draft.revision);
          setStatus('saved');
        })
        .catch((e: unknown) => {
          setStatus(
            e instanceof ConversationApiError && e.status === 409 ? 'changed-elsewhere' : 'unsaved',
          );
        });
    }, DRAFT_AUTOSAVE_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [text, status, projectId, cardId, purpose]);

  return (
    <section aria-label="Task conversation">
      <h2>Conversation</h2>
      {error !== null && <p role="alert">{error}</p>}
      <ul>
        {entries.map((e) => (
          <li key={e.id}>
            <strong>{e.kind}</strong> <time dateTime={e.createdAt}>{e.createdAt}</time>
            <p>{e.body}</p>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => void loadHistory()}>
        Jump to latest
      </button>
      <label>
        Draft{' '}
        <span>
          {status === 'saving'
            ? 'Saving'
            : status === 'saved'
              ? 'Saved'
              : status === 'changed-elsewhere'
                ? 'Changed elsewhere'
                : status === 'unsaved'
                  ? 'Unsaved'
                  : ''}
        </span>
      </label>
      <textarea
        aria-label="Draft"
        value={text}
        onChange={(ev) => {
          textRef.current = ev.target.value;
          setText(ev.target.value);
          setStatus('unsaved');
        }}
      />
      <p>Revision {String(revision)}</p>
      <button
        type="button"
        onClick={() => {
          void enqueueMessage(
            projectId,
            cardId,
            textRef.current,
            `queue-${String(Date.now())}-${String(Math.random())}`,
            purpose,
            revisionRef.current,
          )
            .then(async () => {
              setText('');
              textRef.current = '';
              setRevision(0);
              revisionRef.current = 0;
              await loadQueued();
            })
            .catch(() => setError('Could not queue message.'));
        }}
        disabled={text.trim().length === 0}
      >
        Queue follow-up
      </button>
      <ul aria-label="Queued messages">
        {queued.map((m) => (
          <li key={m.id}>
            <span>
              #{String(m.seq)} {m.status}
            </span>{' '}
            <p>{m.body}</p>
            {m.status === 'queued' && (
              <button
                type="button"
                onClick={() => {
                  void withdrawQueuedMessage(projectId, cardId, m.id)
                    .then(() => void loadQueued())
                    .catch(() => setError('Could not withdraw queued message.'));
                }}
              >
                Withdraw
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
