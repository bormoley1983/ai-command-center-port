/**
 * P04 D1c review surface. Renders only server-computed eligible
 * actions. Acceptance confirmation is bound to the exact
 * run/version/digest tuple; any refresh to a new revision requires
 * fresh consent. A stale 409 preserves the parent-owned draft,
 * clears confirmation, drops the old surface, and focuses the heading.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  getApplicationSupport,
  getOperationJournal,
  type OperationJournal,
  getReviewSurface,
  type ReviewSurface as ReviewSurfaceData,
} from './runs-api.js';

export interface ReviewSurfaceProps {
  runId: number;
  pinnedVersion: number;
  onRefreshPin: () => Promise<void>;
  busy: boolean;
  onAcceptAnalysis: (proposalDigest: string) => Promise<void>;
  onRejectProposal: (proposalDigest: string) => Promise<void>;
  onRerunReview: () => Promise<void>;
}

interface ProposalView {
  id: string;
  status: string;
  proposalDigest: string;
  analysisOnly: boolean;
  operations: Array<{
    id?: number;
    relPath: string;
    baseIdentity: string | null;
    proposedIdentity: string | null;
  }>;
  checks: Array<{ id: number; checkKind: string; observedStatus: string }>;
  reviews: Array<{
    id: number;
    outcome: string;
    verified: boolean;
    findings: string;
    limitations: string | null;
  }>;
  analysisResult?: string | null;
  snapshotOperationId?: string | null;
}

export function ReviewSurface({
  runId,
  pinnedVersion,
  onRefreshPin,
  busy,
  onAcceptAnalysis,
  onRejectProposal,
  onRerunReview,
}: ReviewSurfaceProps): JSX.Element {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const staleRef = useRef<HTMLParagraphElement>(null);
  const supersededRef = useRef<HTMLParagraphElement>(null);
  const decisionInFlightRef = useRef(false);
  const [surface, setSurface] = useState<ReviewSurfaceData | null>(null);
  const [stale, setStale] = useState<{ reason: string; readLink: string } | null>(null);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [applicationUnavailable, setApplicationUnavailable] = useState(false);
  const [journal, setJournal] = useState<OperationJournal | null>(null);
  const genRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const gen = ++genRef.current;
    setLoading(true);
    try {
      const next = await getReviewSurface(runId, pinnedVersion);
      if (genRef.current === gen) {
        setSurface(next);
        setStale(null);
        setLoadFailed(false);
      }
    } catch (error) {
      const body = (error as { detail?: { reason?: string; readLink?: string } }).detail;
      if (genRef.current === gen) {
        setConfirmedKey(null);
        setSurface(null);
        if (body?.reason !== undefined) {
          setStale({
            reason: body.reason,
            readLink: body.readLink ?? `/api/v1/runs/${String(runId)}/review`,
          });
        } else {
          setLoadFailed(true);
        }
      }
    } finally {
      if (genRef.current === gen) {
        setLoading(false);
      }
    }
  }, [runId, pinnedVersion]);

  useEffect(() => {
    if (stale !== null) {
      staleRef.current?.focus();
    }
  }, [stale]);
  const prevSelectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    const enteredSuperseded =
      !viewingCurrent &&
      selected !== null &&
      surface !== null &&
      prevSelectedIdRef.current !== selected.id;
    prevSelectedIdRef.current = selected?.id ?? null;
    if (enteredSuperseded) {
      supersededRef.current?.focus();
    }
  });
  useEffect(() => {
    void load();
    void getApplicationSupport()
      .then((support) => setApplicationUnavailable(!support.available))
      .catch(() => setApplicationUnavailable(true));
  }, [load]);

  const journalOperationId = surface?.latestProposal?.snapshotOperationId ?? null;
  useEffect(() => {
    if (journalOperationId === null) {
      setJournal(null);
      return;
    }
    void getOperationJournal(journalOperationId)
      .then(setJournal)
      .catch(() => setJournal(null));
  }, [journalOperationId]);

  const confirmKey = surface
    ? `${String(surface.runId)}:${String(surface.stateVersion)}:${surface.latestProposal?.proposalDigest ?? ''}`
    : '';
  const confirmed = confirmedKey !== null && confirmedKey === confirmKey;
  const matchesProps =
    surface !== null &&
    surface.runId === runId &&
    surface.stateVersion === pinnedVersion &&
    !loading;
  const canAccept =
    matchesProps &&
    (surface?.eligibleActions ?? []).includes('accept-analysis') &&
    confirmed &&
    confirmKey !== '';
  const history = (surface?.proposals ?? []) as unknown as ProposalView[];
  const selected: ProposalView | null =
    history.find((pr) => pr.id === selectedProposalId) ??
    (surface?.latestProposal as unknown as ProposalView | null) ??
    null;
  const latestProposal = surface?.latestProposal ?? null;
  const viewingCurrent =
    selected !== null && latestProposal !== null && selected.id === latestProposal.id;
  const actions = surface?.eligibleActions ?? [];

  const pinRef = useRef(pinnedVersion);
  pinRef.current = pinnedVersion;
  const mutateThenReload = useCallback(
    async (fn: () => Promise<void>): Promise<void> => {
      if (decisionInFlightRef.current) {
        return;
      }
      decisionInFlightRef.current = true;
      try {
        const pinAtStart = pinRef.current;
        await fn();
        if (pinRef.current === pinAtStart) {
          await load();
        }
      } finally {
        decisionInFlightRef.current = false;
      }
    },
    [load],
  );

  return (
    <section aria-label="Review" data-testid="review-surface">
      <h4 ref={headingRef} tabIndex={-1} data-testid="review-heading">
        Review
      </h4>
      {loadFailed && !stale && (
        <p role="alert" data-testid="review-unavailable">
          Review unavailable.{' '}
          <button type="button" onClick={() => void load()} data-testid="review-retry">
            Retry
          </button>
        </p>
      )}
      {stale !== null && (
        <p ref={staleRef} tabIndex={-1} role="alert" data-testid="review-stale">
          {stale.reason}{' '}
          <button
            type="button"
            data-testid="review-refresh-current"
            onClick={() => void onRefreshPin()}
          >
            Refresh current revision
          </button>
        </p>
      )}
      {journal !== null && (
        <div data-testid="application-journal" role="status">
          <p>
            Application journal: {journal.outcome} (operation status {journal.status})
          </p>
          <ul>
            {journal.paths.map((path) => (
              <li key={path.relPath}>
                {path.relPath}: {path.state}
              </li>
            ))}
          </ul>
          <p>Git state: {journal.gitState ?? 'unknown'}</p>
        </div>
      )}
      {applicationUnavailable && (
        <p role="status" data-testid="application-unavailable">
          No write support — production writes are disabled on this runtime. Analysis can be
          accepted or rejected; no files will be changed.
        </p>
      )}
      {surface !== null && (
        <>
          <ul data-testid="review-revisions">
            {(surface.revisions ?? []).map((r) => (
              <li key={r.revision} data-testid={`review-revision-${String(r.revision)}`}>
                Revision {String(r.revision)}
                {r.superseded ? ' — Superseded' : ''}
                {r.frozen ? ' (frozen)' : ''}
              </li>
            ))}
          </ul>
          {selected !== null && (
            <>
              <label>
                Proposal{' '}
                <select
                  data-testid="review-proposal-picker"
                  value={selected.id}
                  onChange={(e) => setSelectedProposalId(e.target.value)}
                  onKeyDown={(e) => {
                    // Native select arrow-key behaviour is platform-
                    // dependent (some platforms open a popup instead of
                    // stepping), so drive the selection explicitly.
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
                      return;
                    }
                    e.preventDefault();
                    const currentIndex = history.findIndex((pr) => pr.id === selected.id);
                    const nextIndex = e.key === 'ArrowDown' ? currentIndex + 1 : currentIndex - 1;
                    if (nextIndex >= 0 && nextIndex < history.length) {
                      setSelectedProposalId(history[nextIndex]?.id ?? selected.id);
                    }
                  }}
                >
                  {history.map((pr) => (
                    <option key={pr.id} value={pr.id}>
                      {pr.proposalDigest}
                      {pr.id === surface.latestProposal?.id ? ' (current)' : ' (superseded)'}
                    </option>
                  ))}
                </select>
              </label>
              {!viewingCurrent && (
                <p
                  ref={supersededRef}
                  tabIndex={-1}
                  role="alert"
                  data-testid="review-superseded-warning"
                >
                  This is a superseded revision. Decisions apply only to the current revision.
                </p>
              )}
              <p data-testid="review-digest">Digest: {selected.proposalDigest}</p>
              {selected.analysisResult !== undefined && selected.analysisResult !== null && (
                <p data-testid="review-analysis">{selected.analysisResult}</p>
              )}
              <ul data-testid="review-operations">
                {(selected.operations ?? []).map((op, i) => (
                  <li key={String(op.id ?? i)}>
                    {op.relPath}: {op.baseIdentity ?? 'new'} to {op.proposedIdentity ?? 'removed'}
                  </li>
                ))}
              </ul>
              <ul data-testid="review-checks">
                {(selected.checks ?? []).map((c) => (
                  <li key={c.id} data-testid={`review-check-${String(c.id)}`}>
                    {c.checkKind}: {c.observedStatus}
                  </li>
                ))}
              </ul>
              <ul data-testid="review-findings">
                {(selected.reviews ?? []).flatMap((r) => {
                  let parsed: Array<{ severity?: string; message?: string }> = [];
                  try {
                    parsed = JSON.parse(r.findings) as typeof parsed;
                  } catch {
                    /* opaque */
                  }
                  return parsed.map((f, i) => (
                    <li
                      key={`${String(r.id)}-${String(i)}`}
                      data-testid={`review-finding-${String(r.id)}-${String(i)}`}
                    >
                      [{f.severity ?? 'info'}] {f.message ?? ''}
                    </li>
                  ));
                })}
              </ul>
              <ul data-testid="review-review-outcomes">
                {(selected.reviews ?? []).map((r) => (
                  <li key={r.id}>
                    Review {String(r.id)}: {r.outcome} (verified: {String(r.verified)})
                    {r.limitations ? ` — limitations: ${r.limitations}` : ''}
                  </li>
                ))}
              </ul>
              <p data-testid="review-cycle">
                Review cycles: {String(surface.cycle?.consumed ?? 0)} of{' '}
                {String(surface.cycle?.effectiveBudget ?? 0)}
                {surface.cycle?.exhausted === true ? ' — limit reached' : ''}
                {surface.reviewerStatus?.state === 'scheduled_retry' &&
                  surface.reviewerStatus.attemptNumber !== null && (
                    <span data-testid="review-reviewer-status">
                      {' '}
                      — reviewer retry attempt {String(surface.reviewerStatus.attemptNumber)}{' '}
                      scheduled (next:{' '}
                      {new Date(surface.reviewerStatus.nextAttemptAt ?? 0).toISOString()}
                      {surface.reviewerStatus.failureCode
                        ? `, last failure: ${surface.reviewerStatus.failureCode}`
                        : ''}
                      )
                    </span>
                  )}
                {surface.reviewerStatus?.state === 'outage' &&
                  surface.reviewerStatus.priorFailures.length > 0 && (
                    <span data-testid="review-reviewer-prior-failures">
                      {' '}
                      Prior failures:{' '}
                      {surface.reviewerStatus.priorFailures
                        .map(
                          (f) =>
                            `${f.invocationId}${f.failureCode ? ` (${f.failureCode})` : ''}${f.terminalAt ? ` at ${f.terminalAt}` : ''}`,
                        )
                        .join('; ')}
                      .
                    </span>
                  )}
                {surface.reviewerStatus?.state === 'outage' && (
                  <span data-testid="review-reviewer-status">
                    {' '}
                    — reviewer outage
                    {surface.reviewerStatus.outageReason
                      ? `: ${surface.reviewerStatus.outageReason}`
                      : ''}
                  </span>
                )}
                {surface.reviewerStatus?.state === 'outage' && (
                  <span data-testid="review-reviewer-alternatives">
                    {' '}
                    Authorized alternatives:{' '}
                    {surface.reviewerStatus.authorizedAlternatives.length > 0
                      ? surface.reviewerStatus.authorizedAlternatives.join(', ')
                      : 'none'}
                  </span>
                )}
                {surface.reviewerStatus?.state === 'active' && (
                  <span data-testid="review-reviewer-status"> — reviewer active</span>
                )}
              </p>
              {viewingCurrent && actions.includes('accept-analysis') && latestProposal !== null && (
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmedKey(e.target.checked ? confirmKey : null)}
                    data-testid="review-accept-confirm"
                  />{' '}
                  I separately confirm acceptance of digest {latestProposal.proposalDigest}
                </label>
              )}
              <div className="decision-controls">
                {viewingCurrent &&
                  surface !== null &&
                  latestProposal !== null &&
                  actions.includes('accept-analysis') && (
                    <button
                      type="button"
                      disabled={busy || loading || !canAccept}
                      onClick={() =>
                        void mutateThenReload(() => onAcceptAnalysis(latestProposal.proposalDigest))
                      }
                      data-testid="review-accept-analysis"
                    >
                      Accept analysis
                    </button>
                  )}
                {viewingCurrent && actions.includes('reject-proposal') && (
                  <button
                    type="button"
                    disabled={busy || loading || !matchesProps}
                    onClick={() =>
                      void mutateThenReload(() => onRejectProposal(selected.proposalDigest))
                    }
                    data-testid="review-reject-proposal"
                  >
                    Reject proposal
                  </button>
                )}
                {viewingCurrent && actions.includes('rerun-review') && (
                  <button
                    type="button"
                    disabled={busy || loading || !matchesProps}
                    onClick={() => void onRerunReview()}
                    data-testid="review-rerun"
                  >
                    Rerun independent review
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
