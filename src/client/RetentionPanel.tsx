/**
 * F5-5 slice 6 — project retention controls (the user-facing project
 * surface).
 *
 * Renders inside the session-gated board view (project scope — no new
 * access path; project access controls are preserved):
 * - the retention SETTING (read: the current mode + the "retained by
 *   default" contract — deletion is an explicit, previewed action),
 * - the explicit deletion PREVIEW (scope: deletable vs protected vs
 *   in-progress runs, affected categories, excluded unresolved
 *   operations/recovery artifacts WITH their ADR reasons),
 * - a CONFIRMATION step that shows the previewed scope before anything
 *   destructive happens — Cancel issues NO request; Confirm posts the
 *   preview-bound token with the double-submit CSRF header and a
 *   caller-owned idempotency key (K4: a retry re-sends the SAME key),
 * - outcome visibility: the success summary (deleted counts + the
 *   durable cleanup-intent id), a STALE confirmation (409 — the scope or
 *   evidence changed; re-preview required), DENIED (401/403), and
 *   PARTIAL cleanup (pending/failed cleanup intents listed with their
 *   attempts + last error — incomplete cleanup is never hidden).
 */
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import {
  BoardApiError,
  deleteRetentionHistory,
  getRetentionSettings,
  listCleanupIntents,
  previewRetention,
  previewRetentionSurfaces,
  type CleanupIntentRecord,
  type RetentionDeletionRecord,
  type RetentionPreviewRecord,
  type RetentionSettingsRecord,
} from './board-api.js';

interface RetentionPanelProps {
  projectId: number;
}

type SettingsState =
  | { phase: 'loading' }
  | { phase: 'ready'; settings: RetentionSettingsRecord }
  | { phase: 'error'; message: string };

type Outcome =
  | { kind: 'success'; deletion: RetentionDeletionRecord }
  | { kind: 'stale' | 'denied' | 'error'; message: string }
  | null;

/** The total deleted-record count across categories (the actual effects). */
function deletionTotal(deletion: RetentionDeletionRecord): number {
  return Object.values(deletion.deleted).reduce((sum, count) => sum + count, 0);
}

/** The number of categories with a nonzero deleted count. */
function deletionCategories(deletion: RetentionDeletionRecord): number {
  return Object.values(deletion.deleted).filter((count) => count > 0).length;
}

function affectedSummary(preview: RetentionPreviewRecord): string {
  return Object.entries(preview.affected)
    .map(([category, count]) => `${category}: ${String(count)}`)
    .join(' · ');
}

export function RetentionPanel({ projectId }: RetentionPanelProps): JSX.Element {
  // F5-5 slice 6 round-1 (P2) + round-2 (P2): the Board reuses THIS
  // instance across project selections. Every project change bumps a
  // selection GENERATION; every async request stamps it; responses are
  // DISCARDED unless the stamp is still current. The ID comparison alone
  // (round-1's guard) accepted obsolete responses after A -> B -> A (the
  // project is A again); the generation makes every selection unique.
  const generationRef = useRef(0);
  const holdReadSeqRef = useRef(0);
  const [settingsState, setSettingsState] = useState<SettingsState>({ phase: 'loading' });
  const [preview, setPreview] = useState<RetentionPreviewRecord | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  // K4: the caller owns the idempotency key — generated when the
  // confirmation opens and REUSED across retries of the same confirmation.
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [intents, setIntents] = useState<CleanupIntentRecord[] | null>(null);
  const [intentsError, setIntentsError] = useState<string | null>(null);
  const [heldSurfaces, setHeldSurfaces] = useState<string[] | 'unavailable' | null>(null);

  // The intents load stamps the CURRENT selection generation; a late
  // response (the selection moved on — even back to the same project) is
  // discarded.
  const loadIntentsFor = (targetProject: number, generation: number): void => {
    listCleanupIntents(targetProject)
      .then((page) => {
        if (generationRef.current !== generation) {
          return; // discarded: the selection moved on
        }
        setIntents(Array.isArray(page.intents) ? page.intents : []);
        setIntentsError(null);
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) {
          return;
        }
        setIntentsError(error instanceof Error ? error.message : 'Cleanup status unavailable');
      });
  };

  const loadHeldSurfaces = (targetProject: number, generation: number): void => {
    const seq = holdReadSeqRef.current + 1;
    holdReadSeqRef.current = seq;
    setHeldSurfaces(null); // clear the prior snapshot while refreshing
    previewRetentionSurfaces(targetProject)
      .then((page) => {
        if (generationRef.current !== generation || holdReadSeqRef.current !== seq) {
          return;
        }
        setHeldSurfaces(
          page.preview !== undefined && Array.isArray(page.preview.held)
            ? page.preview.held
            : 'unavailable',
        );
      })
      .catch(() => {
        if (generationRef.current === generation && holdReadSeqRef.current === seq) {
          setHeldSurfaces('unavailable');
        }
      });
  };

  // Refresh hold information when the archive panel's hold link is followed,
  // so a hold placed after this panel loaded is shown, not a stale snapshot.
  useEffect(() => {
    const onRefresh = (event: Event): void => {
      const detail = (event as CustomEvent<number>).detail;
      if (detail === projectId) {
        loadHeldSurfaces(projectId, generationRef.current);
      }
    };
    window.addEventListener('retention-holds-refresh', onRefresh);
    return (): void => window.removeEventListener('retention-holds-refresh', onRefresh);
  }, [projectId]);

  // (Re)load the project-scoped state when the selection changes: the
  // generation bumps FIRST (invalidating every in-flight response of the
  // previous selection), then the state resets and the loads stamp the
  // new generation.
  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    setSettingsState({ phase: 'loading' });
    setPreview(null);
    setPreviewError(null);
    setPreviewBusy(false);
    setConfirming(false);
    setDeleting(false);
    setOutcome(null);
    setIdempotencyKey(null);
    // Round-3 (P2): the cleanup status is PROJECT-SCOPED — clear it too,
    // so the new project never displays the previous project's intents
    // (while its request is pending) or its intents alongside an error.
    setIntents(null);
    setIntentsError(null);
    setHeldSurfaces(null);
    loadHeldSurfaces(projectId, generation);
    getRetentionSettings(projectId)
      .then((page) => {
        if (generationRef.current !== generation) {
          return; // discarded: the selection moved on
        }
        // Defensive: a malformed/missing payload is an error state,
        // never a render crash.
        setSettingsState(
          page.retention === undefined
            ? { phase: 'error', message: 'Retention settings unavailable' }
            : { phase: 'ready', settings: page.retention },
        );
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) {
          return;
        }
        setSettingsState({
          phase: 'error',
          message: error instanceof Error ? error.message : 'Retention settings unavailable',
        });
      });
    loadIntentsFor(projectId, generation);
  }, [projectId]);

  const previewLocked = previewBusy || confirming || deleting || settingsState.phase !== 'ready';
  const onPreview = (): void => {
    if (previewLocked) {
      return;
    }
    const generation = generationRef.current;
    setPreviewBusy(true);
    setPreviewError(null);
    setOutcome(null);
    previewRetention(projectId)
      .then((page) => {
        if (generationRef.current !== generation) {
          return; // discarded: the selection moved on
        }
        if (page.preview === undefined) {
          setPreview(null);
          setPreviewError('Preview unavailable');
          return;
        }
        setPreview(page.preview);
        setConfirming(false);
        setIdempotencyKey(null);
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) {
          return;
        }
        setPreview(null);
        setPreviewError(error instanceof Error ? error.message : 'Preview unavailable');
      })
      .finally(() => {
        if (generationRef.current === generation) {
          setPreviewBusy(false);
        }
      });
  };

  const scopeId = useId();
  const previewButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const returnAfterCancel = useRef(false);
  useEffect(() => {
    if (
      !previewBusy &&
      (preview !== null || previewError !== null) &&
      document.activeElement === document.body
    ) {
      previewButton.current?.focus();
    }
  }, [previewBusy, preview, previewError]);

  useEffect(() => {
    if (confirming) {
      cancelButton.current?.focus();
    } else if (returnAfterCancel.current) {
      returnAfterCancel.current = false;
      deleteButton.current?.focus();
    }
  }, [confirming]);

  useEffect(() => {
    // Disabling the confirmation buttons can drop focus. A retry keeps
    // the scope open. Respect navigation elsewhere during the request.
    if (!deleting && outcome !== null && document.activeElement === document.body) {
      const target = confirming ? cancelButton : previewButton;
      target.current?.focus();
    }
  }, [confirming, deleting, outcome]);

  const onDelete = (): void => {
    if (preview === null || previewBusy || deleting) {
      return;
    }
    setConfirming(true);
    setOutcome(null);
    // The idempotency key is generated at confirmation time (onConfirm)
    // and REUSED across retries of the same confirmation (K4).
  };

  const onCancel = (): void => {
    returnAfterCancel.current = true;
    // Cancellation issues NO request — the preview stays for re-confirmation.
    setConfirming(false);
    setOutcome(null);
  };

  const onConfirm = (): void => {
    if (preview === null || previewBusy || deleting) {
      return;
    }
    const generation = generationRef.current;
    setDeleting(true);
    // K4: the caller owns the key — generated on the FIRST confirm and
    // reused across retries (a retry re-sends the SAME key).
    const key = idempotencyKey ?? crypto.randomUUID();
    setIdempotencyKey(key);
    deleteRetentionHistory(key, projectId, preview.token)
      .then((page) => {
        if (generationRef.current !== generation) {
          return; // discarded: the selection moved on
        }
        if (page.deletion === undefined) {
          setOutcome({ kind: 'error', message: 'Deletion failed' });
          setConfirming(false);
          return;
        }
        setOutcome({ kind: 'success', deletion: page.deletion });
        setConfirming(false);
        setPreview(null);
        setIdempotencyKey(null);
        loadIntentsFor(projectId, generation);
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) {
          return; // discarded: the selection moved on
        }
        if (error instanceof BoardApiError && error.status === 409) {
          // Stale confirmation: the previewed scope or current evidence
          // changed (or the preview expired) — nothing was deleted; the
          // user must re-preview.
          setOutcome({
            kind: 'stale',
            message:
              'Confirmation is stale — the previewed scope or current evidence changed. Re-preview before confirming. Nothing was deleted.',
          });
          setConfirming(false);
          setPreview(null);
        } else if (
          error instanceof BoardApiError &&
          (error.status === 401 || error.status === 403)
        ) {
          setOutcome({
            kind: 'denied',
            message: `Deletion denied: ${error.message}`,
          });
          setConfirming(false);
        } else {
          setOutcome({
            kind: 'error',
            message: error instanceof Error ? error.message : 'Deletion failed',
          });
          // Retryable failures keep the confirmation OPEN — the user can
          // retry with the SAME idempotency key (K4). Definitive outcomes
          // (stale 409, denied 401/403) close it above.
        }
      })
      .finally(() => {
        if (generationRef.current === generation) {
          setDeleting(false);
        }
      });
  };

  const scopeLine =
    preview !== null
      ? `Deletable runs: ${String(preview.affected['runs'] ?? 0)} · Protected runs: ${String(preview.protectedRuns.length)} · In progress: ${String(preview.inProgressRuns.length)}`
      : '';

  return (
    <section
      id="retention-panel"
      className="retention-panel"
      aria-label="Retention and deletion"
      data-testid="retention-panel"
    >
      <h3>Retention</h3>

      {settingsState.phase === 'loading' && (
        <p data-testid="retention-loading" aria-live="polite">
          Loading retention settings…
        </p>
      )}
      {settingsState.phase === 'error' && (
        <p role="alert" data-testid="retention-settings-error">
          {settingsState.message}
        </p>
      )}
      {heldSurfaces !== null && (
        <p data-testid="retention-held-surfaces">
          {heldSurfaces === 'unavailable'
            ? 'Retention hold information is unavailable.'
            : heldSurfaces.length > 0
              ? `Active retention hold${heldSurfaces.length === 1 ? '' : 's'} on: ${heldSurfaces.join(', ')}`
              : 'No active retention holds for this project.'}
        </p>
      )}
      {settingsState.phase === 'ready' && (
        <p data-testid="retention-mode">
          Mode: <strong>{settingsState.settings.retentionMode}</strong>{' '}
          <span data-testid="retention-mode-note">
            — history is retained indefinitely by default; deletion is an explicit, previewed
            action.
          </span>
        </p>
      )}

      <div className="retention-actions">
        <button
          type="button"
          disabled={previewLocked}
          ref={previewButton}
          onClick={onPreview}
          data-testid="retention-preview-button"
        >
          {previewBusy ? 'Previewing…' : 'Preview deletable history'}
        </button>
      </div>

      {previewError !== null && (
        <p role="alert" data-testid="retention-preview-error">
          {previewError}
        </p>
      )}

      {preview !== null && (
        <div data-testid="retention-preview">
          <p data-testid="preview-scope" aria-live="polite">
            {scopeLine}
          </p>
          <p data-testid="preview-affected">Affected: {affectedSummary(preview)}</p>
          <ul data-testid="preview-excluded">
            {preview.excluded.map((entry) => (
              <li key={entry.category} data-testid={`excluded-${entry.category}`}>
                {entry.category}: {String(entry.count)} — {entry.reason}
              </li>
            ))}
          </ul>

          {!confirming && (
            <div className="retention-actions">
              <button
                ref={deleteButton}
                disabled={previewBusy}
                type="button"
                onClick={onDelete}
                data-testid="retention-delete-button"
              >
                Delete previewed history…
              </button>
            </div>
          )}

          {confirming && (
            <div data-testid="retention-confirm" role="group" aria-label="Confirm deletion">
              <p id={scopeId} data-testid="confirm-scope">
                This permanently deletes the previewed history — {scopeLine}. The protected run rows
                and required evidence SURVIVE, but eligible child records (events, settled
                invocations, and similar) of protected runs ARE REMOVED with this deletion.
                In-progress history is never touched. Unresolved operations and recovery evidence
                survive until reconciled.
              </p>
              <div className="retention-actions">
                <button
                  type="button"
                  disabled={deleting || previewBusy}
                  aria-describedby={scopeId}
                  onClick={onConfirm}
                  data-testid="retention-confirm-yes"
                >
                  {deleting ? 'Deleting…' : 'Confirm deletion'}
                </button>
                <button
                  type="button"
                  disabled={deleting || previewBusy}
                  ref={cancelButton}
                  aria-describedby={scopeId}
                  onClick={onCancel}
                  data-testid="retention-confirm-no"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {outcome !== null && outcome.kind === 'success' && (
        <p role="status" data-testid="retention-outcome">
          {/* F5-5 slice 6 round-1 (P1): report the ACTUAL effects — the
              deleted-record counts (a protected run's deletable children,
              e.g. events, are removed even though its row survives), not
              just the deleted run rows (which can be zero while child
              history was removed). */}
          Deleted {String(deletionTotal(outcome.deletion))} records across{' '}
          {String(deletionCategories(outcome.deletion))} categories (run rows deleted:{' '}
          {String(outcome.deletion.deletedRuns.length)}; protected runs:{' '}
          {String(outcome.deletion.protectedRuns.length)}; cleanup intent #
          {String(outcome.deletion.cleanupIntentId)}). The protected run rows and required evidence
          survived; eligible child records of protected runs were removed with this deletion.
        </p>
      )}
      {outcome !== null && outcome.kind !== 'success' && (
        <p role="alert" data-testid="retention-outcome">
          {outcome.message}
        </p>
      )}

      <div data-testid="retention-status">
        <h4>Cleanup status</h4>
        {intentsError !== null && (
          <p role="alert" data-testid="cleanup-status-error">
            {intentsError}
          </p>
        )}
        {intents !== null && intents.length === 0 && (
          <p data-testid="cleanup-intents-empty">No cleanup work pending.</p>
        )}
        {intents?.map((intent) => (
          <p key={intent.id} data-testid="cleanup-intent" data-status={intent.status}>
            Intent #{String(intent.id)}: {intent.status} (attempts: {String(intent.attempts)})
            {intent.lastError !== null ? ` — last error: ${intent.lastError}` : ''}
          </p>
        ))}
      </div>
    </section>
  );
}
