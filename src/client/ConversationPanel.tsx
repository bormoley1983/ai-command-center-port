import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { AttachmentList } from './AttachmentList.js';
import {
  fetchAttachments,
  uploadAttachmentFile,
  type ComposerAttachment,
} from './attachments-api.js';
import {
  ConversationApiError,
  fetchDraft,
  fetchHistory,
  saveDraft,
  fetchQueuedMessages,
  enqueueMessage,
  discardDraft,
  withdrawQueuedMessage,
  type QueuedMessage,
  type ConversationEntry,
  type DraftRecord,
} from './conversation-api.js';
import { listSavedReplies, type SavedReply } from './preferences-api.js';
import {
  createUndoStack,
  insertAtCursor,
  undoInsertion,
  type DraftUndoStack,
} from './preferences.js';

export type DraftStatus = 'idle' | 'saving' | 'saved' | 'unsaved' | 'changed-elsewhere';
export const DRAFT_AUTOSAVE_MS = 500;

interface Props {
  projectId: number;
  cardId: number;
  purpose?: string;
  /** Board-held pending draft newer than the durable one; wins on mount
   *  so an unmount inside the autosave window does not lose typed text. */
  initialDraft?: string;
  /** Base revision the pending draft was typed against. */
  initialDraftRevision?: number;
  onDraftChange?: (text: string, revision: number) => void;
  /** Fired when a draft version is acknowledged (autosave success or
   *  queue) so Board can retire only that exact pending version; a
   *  dependent newer pending edit keeps its text but advances to the
   *  acknowledged revision. */
  onDraftSaved?: (text: string, revision: number) => void;
}

export function ConversationPanel({
  projectId,
  cardId,
  purpose = 'follow-up',
  initialDraft,
  initialDraftRevision,
  onDraftChange,
  onDraftSaved,
}: Props): JSX.Element {
  const [entries, setEntries] = useState<ConversationEntry[]>([]);
  const [text, setText] = useState('');
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<DraftStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [confirmationNeeded, setConfirmationNeeded] = useState(false);
  const [savedReplies, setSavedReplies] = useState<SavedReply[]>([]);
  const [undoStack, setUndoStack] = useState<DraftUndoStack>(() => createUndoStack());
  const [insertPreview, setInsertPreview] = useState<string | null>(null);
  const [undoValid, setUndoValid] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const undoStackRef = useRef<DraftUndoStack>(undoStack);
  useEffect(() => {
    undoStackRef.current = undoStack;
  }, [undoStack]);
  const revisionRef = useRef(0);
  // Base revision the composer text was typed against (the durable
  // revision on a clean load, the Board-held pending revision on a
  // pending restore). Saves must use this base, never the newer
  // durable revision discovered on a mismatch.
  const localBaseRef = useRef(0);
  // True when a pending draft was restored over a newer durable
  // revision: all mutations are gated until explicit reconciliation.
  const conflictedRef = useRef(false);
  const durableRef = useRef<{ body: string; revision: number }>({ body: '', revision: 0 });
  const textRef = useRef('');
  // Bumped when a queue submission takes ownership of the composer: any
  // autosave timer or in-flight save started before the bump must not
  // resurrect the queued text as a durable draft.
  const draftGenerationRef = useRef(0);
  const submissionMarkRef = useRef(0);

  const addDroppedOrPasted = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        try {
          const rec = await uploadAttachmentFile(projectId, cardId, file);
          setAttachments((prev) => [...prev, { ...rec, uploadState: 'ready' as const }]);
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Upload failed.');
        }
      }
    },
    [projectId, cardId],
  );
  const loadAttachments = useCallback(async () => {
    try {
      const { attachments: loaded } = await fetchAttachments(projectId, cardId);
      setAttachments(loaded.map((a) => ({ ...a, uploadState: 'ready' as const })));
    } catch {
      /* shown on next load */
    }
  }, [projectId, cardId]);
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
    // Hydrate once per destination: capture the pending draft at effect
    // start so a parent rerender passing a changed initialDraft cannot
    // re-run this effect, reset dirty state, or cancel autosave.
    const pendingDraft = initialDraft;
    const pendingRevision = initialDraftRevision;
    let cancelled = false;
    draftGenerationRef.current += 1;
    setDraftReady(false);
    setEntries([]);
    setStatus('idle');
    setError(null);
    setUndoValid(false);
    setInsertPreview(null);
    setUndoStack(createUndoStack());
    undoStackRef.current = createUndoStack();
    submissionMarkRef.current = 0;
    void (async (): Promise<void> => {
      try {
        const { draft } = await fetchDraft(projectId, cardId, purpose);
        if (cancelled) {
          return;
        }
        const restored: DraftRecord | null = draft;
        // A Board-held pending draft is newer than the durable one and
        // survives an unmount inside the autosave window. Preserve body
        // and base revision together: resume autosave only on a match;
        // on mismatch keep the text but surface a conflict and do not
        // submit against the newer durable revision.
        const body = pendingDraft ?? restored?.body ?? '';
        const durableRevision = restored?.revision ?? 0;
        durableRef.current = { body: restored?.body ?? '', revision: durableRevision };
        setText(body);
        textRef.current = body;
        setRevision(durableRevision);
        if (
          pendingDraft !== undefined &&
          pendingRevision !== undefined &&
          pendingRevision === durableRevision
        ) {
          conflictedRef.current = false;
          localBaseRef.current = pendingRevision;
          revisionRef.current = pendingRevision;
          setStatus('unsaved');
        } else if (
          pendingDraft !== undefined &&
          pendingRevision !== undefined &&
          pendingRevision !== durableRevision
        ) {
          // Preserve the local base: keep reporting pendingRevision so
          // a remount still mismatches instead of overwriting the newer
          // durable revision, and keep the status gated until the user
          // explicitly reconciles.
          conflictedRef.current = true;
          localBaseRef.current = pendingRevision;
          revisionRef.current = pendingRevision;
          setStatus('changed-elsewhere');
        } else {
          conflictedRef.current = false;
          localBaseRef.current = durableRevision;
          revisionRef.current = durableRevision;
        }
        setDraftReady(true);
      } catch {
        if (!cancelled) {
          setError('Could not load draft.');
        }
      }
      await loadHistory();
      await loadQueued();
      await loadAttachments();
      try {
        const loaded = await listSavedReplies();
        if (cancelled) {
          return;
        }
        setSavedReplies(loaded ?? []);
      } catch {
        /* saved replies are optional; composer remains usable */
      }
    })();
    return (): void => {
      cancelled = true;
      // Invalidate any in-flight autosave acknowledgement from this
      // mount so it cannot retire a newer pending edit after remount.
      draftGenerationRef.current += 1;
    };
  }, [projectId, cardId, purpose, loadHistory, loadQueued, loadAttachments]);

  useEffect(() => {
    if (status !== 'unsaved') {
      return;
    }
    const generation = draftGenerationRef.current;
    const timer = setTimeout(() => {
      setStatus('saving');
      const submittedBody = textRef.current;
      void saveDraft(projectId, cardId, purpose, submittedBody, revisionRef.current)
        .then(({ draft }) => {
          if (draftGenerationRef.current !== generation) {
            return;
          }
          revisionRef.current = draft.revision;
          localBaseRef.current = draft.revision;
          setRevision(draft.revision);
          // Always report acknowledgement with the new durable revision:
          // Board retires an exact match and advances a dependent newer
          // pending edit to this revision instead of its stale base.
          onDraftSaved?.(submittedBody, draft.revision);
          // A stale success must not mark newer edits (insert/undo/manual)
          // as saved: advance the revision but stay dirty so a new
          // autosave timer fires for the latest body.
          setStatus(textRef.current === submittedBody ? 'saved' : 'unsaved');
        })
        .catch((e: unknown) => {
          if (draftGenerationRef.current !== generation) {
            return;
          }
          setStatus(
            e instanceof ConversationApiError && e.status === 409 ? 'changed-elsewhere' : 'unsaved',
          );
        });
    }, DRAFT_AUTOSAVE_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [text, status, projectId, cardId, purpose]);

  const insertSavedReply = (reply: SavedReply): void => {
    if (!draftReady) {
      return;
    }
    const cursor = textareaRef.current?.selectionStart ?? textRef.current.length;
    const inserted = insertAtCursor(textRef.current, cursor, reply.text);
    const next: DraftUndoStack = {
      ...inserted,
      previous: [...undoStackRef.current.previous, { text: textRef.current, cursor }],
    };
    // Sync refs before state so autosave/undo see the inserted draft.
    undoStackRef.current = next;
    setUndoStack(next);
    textRef.current = next.text;
    setText(next.text);
    onDraftChange?.(next.text, revisionRef.current);
    if (!conflictedRef.current) {
      setStatus('unsaved');
    }
    setUndoValid(true);
    setInsertPreview(
      `Inserted (not sent): "${reply.text}" into project ${String(projectId)}, card ${String(cardId)} (${purpose}). It does not authorize a command or remote destination.`,
    );
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(next.cursor, next.cursor));
  };
  const undoLastInsertion = (): void => {
    if (!undoValid || undoStackRef.current.previous.length === 0) {
      return;
    }
    const prev = undoInsertion(undoStackRef.current);
    undoStackRef.current = prev;
    setUndoStack(prev);
    textRef.current = prev.text;
    setText(prev.text);
    onDraftChange?.(prev.text, revisionRef.current);
    if (!conflictedRef.current) {
      setStatus('unsaved');
    }
    setInsertPreview('Insertion undone.');
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(prev.cursor, prev.cursor));
  };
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
      <AttachmentList
        projectId={projectId}
        cardId={cardId}
        attachments={attachments}
        onChange={setAttachments}
        onError={setError}
      />
      {confirmationNeeded && (
        <p role="status">
          Attachment-only submission queued: confirm what should be analyzed before it is used.
        </p>
      )}
      {savedReplies?.length > 0 && (
        <div>
          <h3>Saved replies</h3>
          {savedReplies.map((r) => (
            <button
              key={r.id}
              type="button"
              data-testid={`composer-insert-${String(r.id)}`}
              onClick={() => insertSavedReply(r)}
            >
              {r.buttonLabel ?? r.name}
            </button>
          ))}
          <button
            type="button"
            data-testid="composer-undo-insert"
            onClick={undoLastInsertion}
            disabled={!undoValid || undoStack.previous.length === 0}
          >
            Undo insertion
          </button>
          {insertPreview && (
            <p role="status" data-testid="composer-insert-preview">
              {insertPreview}
            </p>
          )}
        </div>
      )}
      <textarea
        ref={textareaRef}
        aria-label="Draft"
        onPaste={(ev) => {
          const files = Array.from(ev.clipboardData?.files ?? []);
          if (files.length > 0) {
            ev.preventDefault();
            void addDroppedOrPasted(files);
          }
        }}
        onDrop={(ev) => {
          ev.preventDefault();
          void addDroppedOrPasted(Array.from(ev.dataTransfer.files));
        }}
        onDragOver={(ev) => ev.preventDefault()}
        value={text}
        onChange={(ev) => {
          textRef.current = ev.target.value;
          onDraftChange?.(ev.target.value, revisionRef.current);
          setText(ev.target.value);
          if (!conflictedRef.current) {
            setStatus('unsaved');
          }
          setUndoValid(false);
          setInsertPreview(null);
          setUndoStack(createUndoStack());
          undoStackRef.current = createUndoStack();
          submissionMarkRef.current = 0;
        }}
      />
      <p>Revision {String(revision)}</p>
      {status === 'changed-elsewhere' && (
        <button
          type="button"
          onClick={() => {
            void fetchDraft(projectId, cardId, purpose)
              .then(({ draft }) => {
                const durable = draft ?? durableRef.current;
                conflictedRef.current = false;
                localBaseRef.current = durable.revision;
                revisionRef.current = durable.revision;
                setRevision(durable.revision);
                setText(durable.body);
                textRef.current = durable.body;
                setStatus('idle');
                onDraftChange?.(durable.body, durable.revision);
                onDraftSaved?.(durable.body, durable.revision);
              })
              .catch(() => setError('Could not load the latest draft.'));
          }}
        >
          Use latest draft
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          if (conflictedRef.current) {
            return;
          }
          submissionMarkRef.current = undoStackRef.current.previous.length;
          const submittedBody = textRef.current;
          const submittedRevision = revisionRef.current;
          // Take ownership immediately: bump the generation so any
          // in-flight autosave is ignored, and drop to idle so the
          // pending autosave timer is cleared by its effect cleanup.
          draftGenerationRef.current += 1;
          const submissionGeneration = draftGenerationRef.current;
          setStatus('idle');
          void enqueueMessage(
            projectId,
            cardId,
            submittedBody,
            `queue-${String(Date.now())}-${String(Math.random())}`,
            purpose,
            submittedRevision,
            ((): number[] | undefined => {
              const ids = attachments.filter((a) => a.uploadState === 'ready').map((a) => a.id);
              return ids.length > 0 ? ids : undefined;
            })(),
          )
            .then(async (result) => {
              setConfirmationNeeded(result.requiresConfirmation === true);
              setAttachments([]);
              // Only clear if the user has not typed a newer draft while
              // the enqueue was pending; newer text owns the composer.
              if (
                textRef.current !== submittedBody &&
                draftGenerationRef.current === submissionGeneration
              ) {
                // Later insertions remain undoable, but only those made
                // after submission; pre-submission snapshots are dropped.
                const truncated: DraftUndoStack = {
                  ...undoStackRef.current,
                  previous: undoStackRef.current.previous.slice(submissionMarkRef.current),
                };
                undoStackRef.current = truncated;
                setUndoStack(truncated);
                setUndoValid(truncated.previous.length > 0);
              }
              if (
                textRef.current === submittedBody &&
                draftGenerationRef.current === submissionGeneration
              ) {
                setUndoValid(false);
                setInsertPreview(null);
                setUndoStack(createUndoStack());
                undoStackRef.current = createUndoStack();
                setText('');
                textRef.current = '';
                setRevision(0);
                revisionRef.current = 0;
                setStatus('idle');
                onDraftSaved?.(submittedBody, 0);
              } else if (
                textRef.current !== submittedBody &&
                draftGenerationRef.current === submissionGeneration
              ) {
                // The durable draft was discarded by the queue: newer
                // typing starts from revision 0, not the deleted base.
                setRevision(0);
                revisionRef.current = 0;
                localBaseRef.current = 0;
                setStatus('unsaved');
                onDraftSaved?.(submittedBody, 0);
              }
              // Reconcile: a draft save that landed after the enqueue
              // transaction would have recreated the queued text; discard
              // only that exact body while the composer is still empty
              // (newer typing is preserved).
              try {
                const { draft } = await fetchDraft(projectId, cardId, purpose);
                if (
                  draft !== null &&
                  draft.body === submittedBody &&
                  (textRef.current === '' || textRef.current === submittedBody)
                ) {
                  await discardDraft(projectId, cardId, purpose);
                  setRevision(0);
                  revisionRef.current = 0;
                }
              } catch {
                /* draft reconciliation is best-effort; queue is durable */
              }
              await loadQueued();
            })
            .catch(() => {
              if (textRef.current === submittedBody) {
                setStatus('unsaved');
              }
              setError('Could not queue message.');
            });
        }}
        disabled={
          status === 'changed-elsewhere' ||
          (text.trim().length === 0 && attachments.every((a) => a.uploadState !== 'ready'))
        }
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
