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
 * filtering).
 *
 * IDENTITY: the durable store emits an INTEGER `payload.flowIssueId`
 * (`flow_issues.id`); the view normalizes it at the boundary (safe
 * integers -> their decimal string; strings preserved; anything else
 * null). Pairing within a (run, type) group then works on the
 * normalized identity:
 * - an exact `flowIssueId` match closes the open row;
 * - a resolution with a KNOWN id NEVER closes a different KNOWN issue:
 *   without an exact match it may only fall back to an identity-less
 *   open row, and only when that is unambiguous (exactly one) —
 *   otherwise the resolution is emitted as an ORPHAN and the open row
 *   is preserved (the unique-open invariant does not supply missing
 *   identity evidence);
 * - a resolution WITHOUT identity falls back to the earliest unmatched
 *   open row (deterministic under the canonical processing order).
 * - FALLBACK PRECEDENCE: a fallback candidate must PRECEDE the
 *   resolution in the DURABLE sequence — a resolution can only close an
 *   issue that opened BEFORE it (an older resolution never attaches to
 *   a later-opened issue). Precedence uses the durable event `seq` when
 *   BOTH events carry it (the authoritative chronology); event IDs are
 *   UUID identities without chronology and never settle a tie by
 *   themselves. WITHOUT sequence evidence the rule is conservative:
 *   only a STRICTLY earlier `occurredAt` qualifies — a timestamp tie is
 *   refused (the resolution stays an orphan) rather than fabricating
 *   precedence. Exact-ID pairing is identity evidence and is not
 *   precedence-bound (same-timestamp exact pairs still pair).
 *
 * ARRIVAL-ORDER INDEPENDENCE: events are processed in a canonical
 * (occurredAt, eventId) order — and in TWO passes (all `opened` events
 * first, then all `resolved` events) — so pairing never depends on the
 * input order, including tied timestamps (the canonical order breaks
 * ties by `eventId`; opens always exist before resolutions pair).
 *
 * Deterministic: rows sorted by (creating event's timestamp, runId,
 * type, issueId); re-deriving from the same events yields deep-equal
 * output whatever their arrival order.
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
  /**
   * The durable event sequence (the events table's `seq`), when the
   * caller supplies it. Sequence is the authoritative chronology for
   * fallback precedence; event IDs are UUID identities WITHOUT
   * chronology and never settle a tie on their own.
   */
  seq?: number;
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
  /**
   * The CREATING event's durable sequence (`seq`), or null when the
   * caller did not supply one — the authoritative chronology for
   * fallback precedence. Internal bookkeeping; stripped from the output
   * rows.
   */
  seq: number | null;
  /** Pairing bookkeeping (not part of the output row). */
  resolvedByEvent?: string;
}

function safeSeq(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/**
 * Durable precedence: does the row (opened event) precede the resolution
 * event? With sequence evidence on BOTH events the durable `seq` is
 * authoritative. Without it the rule is conservative: only a STRICTLY
 * earlier `occurredAt` qualifies — a timestamp tie is refused (event
 * IDs are UUID identities without chronology and never settle a tie).
 */
function precedes(row: Pick<MutableRow, 'sortKey' | 'seq'>, event: FlowIssueEventInput): boolean {
  const rowSeq = row.seq;
  const eventSeq = safeSeq(event.seq);
  if (rowSeq !== null && eventSeq !== null) {
    return rowSeq < eventSeq;
  }
  return row.sortKey < event.occurredAt;
}

function stringOr(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Normalize the durable issue identity at the view boundary: the store
 * emits an INTEGER `flow_issues.id` (safe integer), string forms are
 * preserved as-is, anything else (non-integer, unsafe, other types) is
 * null — a corrupt identity never pairs or fabricates.
 */
function issueIdOr(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  return null;
}

/** The parsed evidence of a flow-issue event (null when malformed). */
interface FlowIssueEvidence {
  type: string;
  issueId: string | null;
  reason: string | null;
  resolution: string | null;
}

function flowIssueEvidence(event: FlowIssueEventInput): FlowIssueEvidence | null {
  const payload = event.payload;
  if (typeof payload !== 'object' || payload === null) {
    return null; // malformed payload: no row, no crash
  }
  const record = payload as Record<string, unknown>;
  const type = stringOr(record.type);
  if (type === null) {
    return null; // the issue type is mandatory evidence
  }
  return {
    type,
    issueId: issueIdOr(record.flowIssueId),
    reason: stringOr(record.reason),
    resolution: stringOr(record.resolution),
  };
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

  // Canonical processing order: (occurredAt, eventId) — the pairing
  // result never depends on the input arrival order, tied timestamps
  // included (eventId breaks the tie deterministically).
  // After dedup the eventIds are unique, so the comparator never sees
  // equal keys: occurredAt first, eventId as the deterministic tie-break.
  const canonical = [...distinct].sort((a, b) =>
    a.occurredAt !== b.occurredAt
      ? a.occurredAt < b.occurredAt
        ? -1
        : 1
      : a.eventId < b.eventId
        ? -1
        : 1,
  );

  const rows: MutableRow[] = [];
  // PASS 1 — every `opened` event creates its row FIRST, so a resolution
  // always sees the open evidence regardless of arrival order.
  for (const event of canonical) {
    if (event.type !== 'flow_issue.opened') {
      continue;
    }
    const evidence = flowIssueEvidence(event);
    if (evidence === null) {
      continue;
    }
    rows.push({
      runId: event.runId,
      type: evidence.type,
      issueId: evidence.issueId,
      openedAt: event.occurredAt,
      status: 'open',
      resolvedAt: null,
      resolution: null,
      reason: evidence.reason,
      sortKey: event.occurredAt,
      seq: safeSeq(event.seq),
    });
  }
  // PASS 2 — every `resolved` event pairs with an open row of the same
  // (run, type) under the identity policy (module header).
  for (const event of canonical) {
    if (event.type !== 'flow_issue.resolved') {
      continue;
    }
    const evidence = flowIssueEvidence(event);
    if (evidence === null) {
      continue;
    }
    const { type, issueId } = evidence;
    // Exact-ID pairing is identity evidence: precedence-free. FALLBACK
    // candidates are bounded to rows that PRECEDE the resolution in
    // durable canonical order — a resolution can only close an issue
    // that opened before it (an older resolution never attaches to a
    // later-opened issue; ties are conservative).
    const eligible = rows.filter(
      (row) =>
        row.status === 'open' &&
        row.runId === event.runId &&
        row.type === type &&
        row.resolvedByEvent === undefined &&
        precedes(row, event),
    );
    let match: MutableRow | undefined;
    if (issueId !== null) {
      match = rows.find(
        (row) =>
          row.status === 'open' &&
          row.runId === event.runId &&
          row.type === type &&
          row.resolvedByEvent === undefined &&
          row.issueId === issueId,
      );
      if (match === undefined) {
        // No exact match: a KNOWN id must never close a DIFFERENT known
        // issue. Fall back to a PRECEDING identity-less open row only
        // when that is unambiguous (exactly one); otherwise this
        // resolution is an orphan and the open row is preserved.
        const identityless = eligible.filter((row) => row.issueId === null);
        if (identityless.length === 1) {
          match = identityless[0];
        }
      }
    } else {
      // The resolution carries no identity: the earliest PRECEDING
      // unmatched open row (canonical creation order) — deterministic.
      match = eligible[0];
    }
    if (match === undefined) {
      // Orphan resolution: its own events are the only evidence.
      rows.push({
        runId: event.runId,
        type,
        issueId,
        openedAt: null,
        status: 'resolved',
        resolvedAt: event.occurredAt,
        resolution: evidence.resolution,
        reason: null,
        sortKey: event.occurredAt,
        seq: safeSeq(event.seq),
        resolvedByEvent: event.eventId,
      });
      continue;
    }
    match.status = 'resolved';
    match.resolvedAt = event.occurredAt;
    match.resolution = evidence.resolution;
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
  return sorted.map(
    ({ sortKey: _sortKey, seq: _seq, resolvedByEvent: _resolvedByEvent, ...row }) => row,
  );
}
