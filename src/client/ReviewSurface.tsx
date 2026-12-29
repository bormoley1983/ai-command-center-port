/**
 * P04 D1c review surface. Renders ONLY server-computed eligible
 * actions. A stale pin (409 from GET /review?expectedStateVersion=)
 * preserves the user's draft answer (this component never owns it),
 * clears the separate acceptance confirmation, shows the server's
 * reason + fresh read link, and returns focus to the changed heading.
 * Final acceptance is a separate, explicit user confirmation — never
 * inferred from a checkmark carried over from a previous revision.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { getReviewSurface, type ReviewSurface as ReviewSurfaceData } from './runs-api.js';

export interface ReviewSurfaceProps {
  runId: number;
  /** Run version pinned by the caller; the fetch is bound to it. */
  pinnedVersion: number;
  busy: boolean;
  onAcceptAnalysis: (proposalDigest: string) => Promise<void>;
  onRejectProposal: () => Promise<void>;
  onRerunReview: () => Promise<void>;
}

export function ReviewSurface({
  runId,
  pinnedVersion,
  busy,
  onAcceptAnalysis,
  onRejectProposal,
  onRerunReview,
}: ReviewSurfaceProps): JSX.Element {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [surface, setSurface] = useState<ReviewSurfaceData | null>(null);
  const [stale, setStale] = useState<{ reason: string; readLink: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    try {
      const next = await getReviewSurface(runId, pinnedVersion);
      if (genRef.current === gen) {
        setSurface(next);
        setStale(null);
      }
    } catch (error) {
      const body = (error as { detail?: { reason?: string; readLink?: string } }).detail;
      if (genRef.current === gen && body?.reason !== undefined) {
        // Stale: keep any draft owned by the parent, drop confirmations.
        setStale({
          reason: body.reason,
          readLink: body.readLink ?? `/api/v1/runs/${String(runId)}/review`,
        });
        setConfirmed(false);
        headingRef.current?.focus();
      }
    }
  }, [runId, pinnedVersion]);

  useEffect(() => {
    void load();
  }, [load]);

  const confirmKey = surface
    ? `${String(surface.runId)}:${String(surface.stateVersion)}:${surface.latestProposal?.proposalDigest ?? ''}`
    : '';
  const canAccept =
    (surface?.eligibleActions ?? []).includes('accept-analysis') && confirmed && confirmKey !== '';

  return (
    <section aria-label="Review" data-testid="review-surface">
      <h4 ref={headingRef} tabIndex={-1} data-testid="review-heading">
        Review
      </h4>
      {stale !== null && (
        <p role="alert" data-testid="review-stale">
          {stale.reason}{' '}
          <a href={stale.readLink} data-testid="review-read-link">
            Read current revision
          </a>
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
          {surface.latestProposal !== null && surface.latestProposal !== undefined && (
            <>
              <p data-testid="review-digest">Digest: {surface.latestProposal.proposalDigest}</p>
              <ul data-testid="review-checks">
                {(surface.latestProposal.checks ?? []).map((c) => (
                  <li key={c.id} data-testid={`review-check-${String(c.id)}`}>
                    {c.checkKind}: {c.observedStatus}
                  </li>
                ))}
              </ul>
              <ul data-testid="review-findings">
                {(surface.latestProposal.reviews ?? []).flatMap((r) => {
                  let parsed: Array<{ severity?: string; message?: string }> = [];
                  try {
                    parsed = JSON.parse(r.findings) as typeof parsed;
                  } catch {
                    /* opaque findings stay hidden */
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
              <p data-testid="review-cycle">
                Review cycles: {String(surface.cycle?.consumed ?? 0)} of{' '}
                {String(surface.cycle?.effectiveBudget ?? 0)}
                {surface.cycle?.exhausted === true ? ' — limit reached' : ''}
                {surface.reviewerAvailable ? '' : ' — reviewer unavailable'}
              </p>
              {(surface.eligibleActions ?? []).includes('accept-analysis') && (
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    data-testid="review-accept-confirm"
                  />{' '}
                  I separately confirm acceptance of digest {surface.latestProposal.proposalDigest}
                </label>
              )}
              <div className="decision-controls">
                {(surface.eligibleActions ?? []).includes('accept-analysis') && (
                  <button
                    type="button"
                    disabled={busy || !canAccept}
                    onClick={() => void onAcceptAnalysis(surface.latestProposal!.proposalDigest)}
                    data-testid="review-accept-analysis"
                  >
                    Accept analysis
                  </button>
                )}
                {(surface.eligibleActions ?? []).includes('reject-proposal') && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onRejectProposal()}
                    data-testid="review-reject-proposal"
                  >
                    Reject proposal
                  </button>
                )}
                {(surface.eligibleActions ?? []).includes('rerun-review') && (
                  <button
                    type="button"
                    disabled={busy}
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
