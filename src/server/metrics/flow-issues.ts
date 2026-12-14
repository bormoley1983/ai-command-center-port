/**
 * F5-4 metrics — flow-issues view (plan F5-4 slice 6, spec M0-10: "a
 * flow-issues report shows run, type, opened time, status and resolution
 * for extended loops, reviewer outages and unresolved recovery").
 *
 * Pure computation over the durable `flow_issue.opened` /
 * `flow_issue.resolved` events (F5-2 owns the record + events, F5-3 the
 * outage types; this module is the F5-4 REPORT that consumes them).
 * Reading the event stream into {@link FlowIssueEventInput}[] is the
 * projection layer's job, not this module's.
 *
 * EVIDENCE-ONLY CONTRACT ("show only evidence actually available"):
 * - A row exists only if an `opened` (or orphan `resolved`) event exists
 *   for it — nothing is synthesized. With no recovery events in the
 *   stream (F6 has not landed), the view shows NO recovery rows: the
 *   view is TYPE-AGNOSTIC (the `type` vocabulary is application-level,
 *   D2 — F5-2/F5-3 add types without a schema change), so F6's future
 *   recovery events surface as rows like any other issue, and an OPEN
 *   one IS an unresolved recovery. No type is special-cased.
 * - Missing evidence stays null: a resolved event without resolution
 *   text yields `resolution: null` (never an invented resolution); an
 *   opened event without a reason/flowIssueId yields nulls; an orphan
 *   resolution (resolved without opened evidence) shows with
 *   `openedAt: null` — its own events are the only evidence.
 * - Malformed payloads (non-object, missing string `type`) are ignored
 *   defensively — a corrupt record never crashes or fabricates a row.
 *
 * REPLAYS: events are deduplicated by `event_id` (first occurrence
 * wins — the same rule as the slice-3 counters), so a replay never
 * duplicates a row or overwrites the first resolution evidence.
 *
 * AS-OF: events dated after `now` are not yet evidence and are ignored
 * (the view is a point-in-time report; `now` unparseable -> no
 * filtering). Resolution pairing within a (run, type) group prefers an
 * exact `flowIssueId` match, then falls back to the earliest unmatched
 * open event (the store's partial unique index keeps at most one OPEN
 * issue per (run, type), so the fallback is unambiguous in practice).
 *
 * Deterministic: rows sorted by (openedAt-or-resolvedAt, runId, type,
 * issueId); re-deriving from the same events yields deep-equal output.
 */

/**
 * The minimal event shape the view consumes (the projection layer maps a
 * durable `EventRecord` onto it).
 */
export interface FlowIssueEventInput {
  /** The dedup identity (the events table's unique UUID). */
  eventId: string;
  /** The event type (`flow_issue.opened` / `flow_issue.resolved`; others ignored). */
  type: string;
  /** The run the issue belongs to (the event's `run_id`). */
  runId: string;
  /** ISO timestamp (the event's `occurred_at`). */
  occurredAt: string;
  /** The parsed event payload (shape varies by type). */
  payload?: unknown;
}

/** One flow-issue row of the view: run, type, opened time, status, resolution. */
export interface FlowIssueViewRow {
  runId: string;
  /** The issue type (application-level vocabulary — never special-cased). */
  type: string;
  /** The durable issue identity (`flowIssueId`), or null when not evidenced. */
  issueId: string | null;
  /** ISO timestamp the issue was opened, or null for an orphan resolution. */
  openedAt: string | null;
  /** 'open' (unresolved) or 'resolved'. */
  status: 'open' | 'resolved';
  /** ISO timestamp the issue was resolved, or null while open. */
  resolvedAt: string | null;
  /** The resolution evidence, or null when not evidenced (never invented). */
  resolution: string | null;
  /** The opening reason evidence, or null when not evidenced. */
  reason: string | null;
}

interface MutableRow {
  runId: string;
  type: string;
  issueId: string | null;
  openedAt: string | null;
  status: 'open' | 'resolved';
  resolvedAt: string | null;
  resolution: string | null;
  reason: string | null;
  /**
   * Deterministic sort key: the event that CREATED the row (the opened
   * event's timestamp, or the orphan resolution's) — every row has
   * exactly one, so the comparator never needs a fallback. Internal
   * bookkeeping; stripped from the output rows.
   */
  sortKey: string;
  /** Pairing bookkeeping (not part of the output row). */
  resolvedByEvent?: string;
}

function stringOr(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Build the flow-issues view from the durable flow-issue events.
 * Deterministic and evidence-only (see the module contract).
 */
export function buildFlowIssueView(
  events: readonly FlowIssueEventInput[],
  now: string,
): FlowIssueViewRow[] {
  const nowMs = Date.parse(now);
  // Deduplicate by event_id — FIRST occurrence wins (the event stream's
  // order is authoritative); a replay never duplicates a row or
  // overwrites the first resolution evidence.
  const seen = new Set<string>();
  const distinct: FlowIssueEventInput[] = [];
  for (const event of events) {
    if (seen.has(event.eventId)) {
      continue;
    }
    seen.add(event.eventId);
    // AS-OF: an event dated after `now` is not yet evidence.
    if (Number.isFinite(nowMs)) {
      const occurredMs = Date.parse(event.occurredAt);
      if (Number.isFinite(occurredMs) && occurredMs > nowMs) {
        continue;
      }
    }
    distinct.push(event);
  }

  const rows: MutableRow[] = [];
  for (const event of distinct) {
    if (event.type !== 'flow_issue.opened' && event.type !== 'flow_issue.resolved') {
      continue; // unrelated event types are not flow-issue evidence
    }
    const payload = event.payload;
    if (typeof payload !== 'object' || payload === null) {
      continue; // malformed payload: no row, no crash
    }
    const record = payload as Record<string, unknown>;
    const type = stringOr(record.type);
    if (type === null) {
      continue; // the issue type is mandatory evidence
    }
    const issueId = stringOr(record.flowIssueId);
    if (event.type === 'flow_issue.opened') {
      rows.push({
        runId: event.runId,
        type,
        issueId,
        openedAt: event.occurredAt,
        status: 'open',
        resolvedAt: null,
        resolution: null,
        reason: stringOr(record.reason),
        sortKey: event.occurredAt,
      });
      continue;
    }
    // RESOLVED: pair with an open row of the same (run, type).
    // Prefer an exact flowIssueId match; fall back to the earliest
    // unmatched open row (the store keeps at most one OPEN per (run,
    // type)). No open row -> an orphan resolution: its own events are
    // the only evidence (openedAt null).
    const candidates = rows.filter(
      (row) =>
        row.status === 'open' &&
        row.runId === event.runId &&
        row.type === type &&
        row.resolvedByEvent === undefined,
    );
    const match =
      (issueId !== null ? candidates.find((row) => row.issueId === issueId) : undefined) ??
      candidates[0];
    if (match === undefined) {
      rows.push({
        runId: event.runId,
        type,
        issueId,
        openedAt: null,
        status: 'resolved',
        resolvedAt: event.occurredAt,
        resolution: stringOr(record.resolution),
        reason: null,
        sortKey: event.occurredAt,
        resolvedByEvent: event.eventId,
      });
      continue;
    }
    match.status = 'resolved';
    match.resolvedAt = event.occurredAt;
    match.resolution = stringOr(record.resolution);
    match.resolvedByEvent = event.eventId;
    if (match.issueId === null) {
      match.issueId = issueId; // adopt the resolution's identity if the open event had none
    }
  }

  const sorted = [...rows].sort((a, b) => {
    if (a.sortKey !== b.sortKey) {
      return a.sortKey < b.sortKey ? -1 : 1;
    }
    if (a.runId !== b.runId) {
      return a.runId < b.runId ? -1 : 1;
    }
    if (a.type !== b.type) {
      return a.type < b.type ? -1 : 1;
    }
    const aId = a.issueId ?? '';
    const bId = b.issueId ?? '';
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
  return sorted.map(({ sortKey: _sortKey, resolvedByEvent: _resolvedByEvent, ...row }) => row);
}
