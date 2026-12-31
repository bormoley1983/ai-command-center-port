/**
 * F5-4 metrics — projection assembly (plan F5-4 slice 5: task / project /
 * cross-project views).
 *
 * Assembles the slices 2-4 primitives into the three view levels from
 * durable state/events, plus the M0-10 additions the projection contract
 * must preserve:
 * - time: {@link derivePhaseIntervals} + {@link computeRunTimeMetrics}
 *   (ADR 0009), EXTENDED here with the two durable evidence kinds the
 *   lifecycle events cannot express: an interrupted run's LAST CONFIRMED
 *   ACTIVITY caps the interrupted phase's ACTIVE time and marks the run
 *   PARTIAL (rule 5 — ELAPSED stays creation-to-now for a non-terminal
 *   run per rule 3), and persisted RETRY-WAIT windows are subtracted
 *   from the REVIEW phase's active time ONLY (rule 4 — outage backoff is
 *   never review work, and a later phase's time is never removed).
 * - counts: {@link countDeduplicatedEvents} (dedup by `event_id`).
 * - costs: {@link aggregateCosts} over `invocation_id`-deduplicated usage
 *   (a replayed invocation never double-counts).
 * - tokens: M0-10 "aggregate tokens over distinct invocations, display
 *   missing data" — per-field known/unknown counts over the same
 *   deduplicated invocations; a missing/negative/non-finite token value
 *   is UNKNOWN (null), a reported zero is a numeric 0.
 *
 * OWNERSHIP: a durable `event_id` / `invocation_id` belongs to exactly ONE
 * run. The same id under two different runs is conflicting ownership —
 * the projection REJECTS it (throws) instead of emitting views where a
 * child counts a record the parent drops (or vice versa). Same-run
 * duplicates are replays and deduplicate (first occurrence wins).
 *
 * RECONCILIATION POLICY (precision): scope currency/token totals are
 * composed HIERARCHICALLY from the displayed child totals (project =
 * composition of its tasks' totals, global = composition of its projects'
 * totals), each composition summing the child values in canonical
 * ascending order. The hierarchy therefore reconciles EXACTLY with the
 * numbers a consumer sees and adds: a contribution too small to survive
 * next to a huge one rounds away identically at every level (IEEE-754
 * doubles are the documented representation; there is no hidden
 * re-summation of raw records at parent levels that could disagree with
 * the displayed children). An overflowed (unavailable) child total keeps
 * the composed total unavailable (null) — unavailability is sticky
 * upward. Counts are exact integers and sum without rounding.
 *
 * Pure computation over the input records; reading durable state into
 * these shapes is the caller's job (the API/routes layer, slice 7), not
 * this module's. The projection is RE-DERIVED on every call from the same
 * input — nothing is cached — so re-deriving after a restart from the
 * same durable rows yields deep-equal results.
 */
import { isTerminalRunState } from '../runs/lifecycle.js';
import {
  computeRunTimeMetrics,
  derivePhaseIntervals,
  type PhaseInterval,
  type RunTimeMetrics,
  type StateTransition,
} from './intervals.js';
import {
  countDeduplicatedEvents,
  type CountableEvent,
  type DeduplicatedEventCounts,
} from './event-counts.js';
import { aggregateCosts, type CostAggregation, type CostRecord } from './costs.js';

/** A persisted retry/outage-backoff wait window to exclude from active time. */
export interface RetryWait {
  /** ISO timestamp — the wait began (the retry was scheduled). */
  startedAt: string;
  /** ISO timestamp, or null while the wait is still open (excluded up to now). */
  endedAt: string | null;
}

/**
 * One invocation's usage record: the slice-4 cost fields PLUS the token
 * evidence M0-10 aggregates over distinct invocations. Token values are
 * null when not reported (unknown), never an invented zero.
 */
export interface ProjectedUsage extends CostRecord {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  /** D6b: cache tokens INCLUDED in promptTokens (read hits) when reported. */
  cacheReadTokens?: number | null;
  /** D6b: additional cache writes when reported. */
  cacheWriteTokens?: number | null;
  /** D6b: durable receipt instant (usage table recorded_at) for window attribution. */
  recordedAt?: string;
}

export interface MetricsWindow {
  from?: string;
  to?: string;
}

/** One projected invocation (the durable invocation identity + its usage). */
export interface ProjectedInvocation {
  /** The invocation's durable identity (a same-run replay repeats it). */
  invocationId: string;
  usage: ProjectedUsage;
  /**
   * The invocation's durable route model (F5-4 slice 7: the model filter
   * evidence). Additive and OPTIONAL — the projection itself never reads
   * it; the adapter (slice 7) supplies it from `reviewer_invocations`,
   * and the filters module narrows invocations by it.
   */
  model?: string | null;
  /** D6b: agent/role that produced the invocation (e.g. worker, reviewer). */
  agent?: string | null;
  /** D6b: service instance that executed the invocation. */
  service?: string | null;
  /** D6b: invocation start (UTC ISO) when recorded. */
  startedAt?: string | null;
  /** D6b: invocation terminal time (UTC ISO), null while open. */
  endedAt?: string | null;
}

/**
 * One run's durable input for the projection (the caller maps the runs
 * table + the event stream onto this shape).
 */
export interface ProjectedRunInput {
  runId: string;
  projectId: string;
  /** The run's `created_at` (ISO timestamp). */
  createdAt: string;
  /** The run's ordered state transitions (`run.created` + `run.transitioned`). */
  transitions: readonly StateTransition[];
  /** The run's events (any type; the counters pick what they count). */
  events: readonly CountableEvent[];
  /** The run's invocations with their usage records. */
  invocations: readonly ProjectedInvocation[];
  /**
   * The run's last confirmed activity (durable evidence for an
   * interrupted run). When present and the run's final interval is open
   * and NON-TERMINAL, that interval is bounded here and marked
   * interrupted: the interrupted phase's ACTIVE time never extends past
   * the last confirmed activity and the run is PARTIAL (ADR 0009 rule
   * 5). ELAPSED is unaffected (rule 3: creation to now for a
   * non-terminal run). A terminal run's bounded history is never
   * truncated by this evidence.
   */
  lastConfirmedActivityAt?: string | null;
  /**
   * The run's durable OUTCOME evidence (F5-4 slice 7: the outcome filter).
   * Additive and OPTIONAL — the projection itself never reads it; the
   * adapter supplies the run's TERMINAL state when the run reached one
   * (and null/absent while open or unevidenced), and the filters module
   * matches it. A run without outcome evidence never matches an outcome
   * filter (evidence-only).
   */
  outcome?: string | null;
  /**
   * Persisted retry/outage-backoff wait windows overlapping this run;
   * their time is EXCLUDED from the REVIEW phase's active time ONLY
   * (ADR 0009 rule 4 — a retry can stay pending while the run advances
   * into another phase; that phase's time is real work). An open window
   * excludes review activity up to `now`.
   */
  retryWaits?: readonly RetryWait[];
}

/** One token field's aggregation over distinct invocations. */
export interface TokenFieldTotals {
  /** Sum of KNOWN values (canonical ascending order), or null when no
   * value is known or the sum overflows — never zero-as-fact. */
  total: number | null;
  /** Invocations with a known (non-negative, finite) value for the field. */
  knownCount: number;
  /** Invocations whose value for the field is UNKNOWN. */
  unknownCount: number;
}

/** The token view (M0-10: aggregate tokens over distinct invocations). */
export interface TokenTotals {
  prompt: TokenFieldTotals;
  completion: TokenFieldTotals;
  total: TokenFieldTotals;
}

/** The task (run) level view. */
export interface TaskMetrics {
  runId: string;
  projectId: string;
  /** D6b: run creation instant (UTC ISO) for day/hour bucketing. */
  createdAt: string;
  time: RunTimeMetrics & {
    /** D6b: canonical elapsed interval [creation, terminal/now] for clipping. */
    elapsedInterval?: { startedAt: string; endedAt: string };
    /** D6b: canonical ACTIVE intervals (retry waits excluded) for clipping. */
    activeIntervals?: Array<{ startedAt: string; endedAt: string }>;
  };
  counts: DeduplicatedEventCounts;
  costs: CostAggregation;
  tokens: TokenTotals;
}

/** The project / global level view (the same shape at both levels). */
export interface ScopeMetrics {
  projectId?: string;
  runCount: number;
  /** Sum of the runs' elapsed ms. */
  elapsedMs: number;
  /** Sum of the runs' active ms. */
  activeMs: number;
  /** Runs whose durations are PARTIAL (open/interrupted) — never complete fact. */
  partialRunCount: number;
  counts: DeduplicatedEventCounts;
  costs: CostAggregation;
  tokens: TokenTotals;
}

/** The full projection: task views, project views and the global view. */
export interface MetricsProjection {
  /** Per-run views, sorted by runId (deterministic). */
  tasks: TaskMetrics[];
  /** Per-project views, sorted by projectId (deterministic). */
  projects: ScopeMetrics[];
  /** The cross-project view. */
  global: ScopeMetrics;
}

/**
 * Canonical summation: sort the values ascending (order-independent,
 * rounding-minimal) and accumulate; a non-finite running sum (overflow)
 * makes the total explicitly unavailable (null, JSON-serializable —
 * never Infinity, never a numeric zero standing in for an absent
 * aggregate). An empty list has no known aggregate -> null.
 */
function canonicalSum(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let sum = 0;
  for (const value of [...values].sort((a, b) => a - b)) {
    sum += value;
    if (!Number.isFinite(sum)) {
      return null; // overflow: explicitly unavailable
    }
  }
  return sum;
}

/**
 * Deduplicate invocations by `invocation_id` — the FIRST occurrence of
 * each id wins (the same replay rule as the event stream), so a
 * duplicated invocation row can never double-count costs or tokens.
 */
function deduplicateInvocations(
  invocations: readonly ProjectedInvocation[],
): ProjectedInvocation[] {
  const seen = new Set<string>();
  const result: ProjectedInvocation[] = [];
  for (const invocation of invocations) {
    if (seen.has(invocation.invocationId)) {
      continue;
    }
    seen.add(invocation.invocationId);
    result.push(invocation);
  }
  return result;
}

function isValidTokenValue(value: number | null): value is number {
  return value !== null && Number.isInteger(value) && Number.isFinite(value) && value >= 0;
}

function tokenField(values: readonly (number | null)[]): TokenFieldTotals {
  const known = values.filter(isValidTokenValue);
  return {
    total: canonicalSum(known),
    knownCount: known.length,
    unknownCount: values.length - known.length,
  };
}

function aggregateTokens(invocations: readonly ProjectedInvocation[]): TokenTotals {
  const distinct = deduplicateInvocations(invocations);
  const field = (pick: (usage: ProjectedUsage) => number | null): TokenFieldTotals =>
    tokenField(distinct.map((invocation) => pick(invocation.usage)));
  return {
    prompt: field((usage) => usage.promptTokens),
    completion: field((usage) => usage.completionTokens),
    total: field((usage) => usage.totalTokens),
  };
}

/**
 * Bound the run's final OPEN interval at the last confirmed activity
 * (interrupted-run evidence): the interval is closed there and marked
 * interrupted, so the run is PARTIAL and elapsed/active time never
 * extends past the last confirmed activity. An open FINAL interval only
 * — a terminal run's history is already bounded and is never truncated;
 * evidence older than the interval's start cannot bound it (ignored).
 */
function applyInterruption(
  intervals: readonly PhaseInterval[],
  lastConfirmedActivityAt: string | null | undefined,
): PhaseInterval[] {
  if (lastConfirmedActivityAt === null || lastConfirmedActivityAt === undefined) {
    return [...intervals];
  }
  // `derivePhaseIntervals` always returns at least the draft interval, so
  // `intervals` is never empty here.
  const result = [...intervals];
  const last = result[result.length - 1]!;
  const lastConfirmedMs = Date.parse(lastConfirmedActivityAt);
  if (
    last.endedAt === null &&
    !isTerminalRunState(last.state) &&
    Number.isFinite(lastConfirmedMs) &&
    lastConfirmedMs >= Date.parse(last.startedAt)
  ) {
    result[result.length - 1] = {
      ...last,
      endedAt: lastConfirmedActivityAt,
      interrupted: true,
    };
  }
  return result;
}

/**
 * Subtract the retry-wait windows from the intervals: each interval is
 * split around the waits it overlaps (outage backoff is never active
 * work). Openness is preserved on the piece that reaches the end (an
 * open interval still open after the waits stays open); a piece fully
 * covered by waits disappears. Waits outside the run timeline change
 * nothing.
 */
function excludeRetryWaits(
  intervals: readonly PhaseInterval[],
  waits: readonly RetryWait[],
  nowMs: number,
): PhaseInterval[] {
  if (waits.length === 0) {
    return [...intervals];
  }
  const windows = waits
    .map((wait) => {
      const startMs = Date.parse(wait.startedAt);
      const endMs = wait.endedAt === null ? nowMs : Date.parse(wait.endedAt);
      return [startMs, Math.max(startMs, endMs)] as [number, number];
    })
    .filter(([startMs, endMs]) => Number.isFinite(startMs) && Number.isFinite(endMs));
  if (windows.length === 0) {
    return [...intervals];
  }
  const result: PhaseInterval[] = [];
  for (const interval of intervals) {
    // ADR 0009 rule 4: the outage-backoff subtraction applies to the
    // REVIEW phase's active time ONLY — a scheduled retry can remain
    // pending while the run advances into another phase (a manual review
    // handing back to correction execution), and that later phase's time
    // is real work, not backoff. Non-review intervals pass through whole.
    if (interval.phase !== 'review') {
      result.push({ ...interval });
      continue;
    }
    const startMs = Date.parse(interval.startedAt);
    const isOpen = interval.endedAt === null;
    const endMs = isOpen ? nowMs : Date.parse(interval.endedAt!);
    // Pieces of [startMs, endMs] not covered by any wait window; a null
    // piece end keeps the interval OPEN (it still reaches `now`).
    let pieces: Array<[number, number | null]> = [[startMs, isOpen ? null : endMs]];
    for (const [waitStart, waitEnd] of windows) {
      const next: Array<[number, number | null]> = [];
      for (const [pieceStart, pieceEndRaw] of pieces) {
        const pieceEnd = pieceEndRaw ?? nowMs;
        // No overlap (touching at a point is not an overlap): keep.
        if (waitEnd <= pieceStart || waitStart >= pieceEnd) {
          next.push([pieceStart, pieceEndRaw]);
          continue;
        }
        // Left remainder: closed at the wait's start (empty if the piece
        // began exactly at the wait).
        if (waitStart > pieceStart) {
          next.push([pieceStart, waitStart]);
        }
        // Right remainder: keeps the piece's openness; only exists when
        // the wait ends strictly before the piece does.
        if (waitEnd < pieceEnd) {
          next.push([waitEnd, pieceEndRaw]);
        }
      }
      pieces = next;
    }
    for (const [pieceStart, pieceEndRaw] of pieces) {
      if (pieceEndRaw !== null && pieceEndRaw <= pieceStart) {
        continue; // zero-length piece
      }
      result.push({
        ...interval,
        startedAt: isoOr(pieceStart),
        endedAt: pieceEndRaw === null ? null : isoOr(pieceEndRaw),
      });
    }
  }
  return result;
}

function isoOr(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Compose a scope's cost aggregation HIERARCHICALLY from the displayed
 * child buckets: counts sum exactly; each currency's total is the
 * canonical ascending sum of the children's NUMERIC totals, or null when
 * no child has a numeric total (unknown-only) or any contributing child
 * overflowed (unavailable is sticky upward). The composition reconciles
 * exactly with the displayed child numbers at every level.
 */
function composeCosts(children: readonly CostAggregation[]): CostAggregation {
  const byCurrency = new Map<
    string,
    { knownCount: number; unknownCount: number; totals: number[]; overflowed: boolean }
  >();
  let knownCount = 0;
  let unknownCount = 0;
  for (const child of children) {
    knownCount += child.knownCount;
    unknownCount += child.unknownCount;
    for (const bucket of child.currencies) {
      const entry = byCurrency.get(bucket.currency) ?? {
        knownCount: 0,
        unknownCount: 0,
        totals: [],
        overflowed: false,
      };
      entry.knownCount += bucket.knownCount;
      entry.unknownCount += bucket.unknownCount;
      if (bucket.knownCount > 0 && bucket.total === null) {
        entry.overflowed = true; // a known-cost bucket that overflowed
      } else if (bucket.total !== null) {
        entry.totals.push(bucket.total);
      }
      byCurrency.set(bucket.currency, entry);
    }
  }
  const currencies = [...byCurrency.entries()]
    .map(([currency, entry]) => ({
      currency,
      total: entry.overflowed ? null : canonicalSum(entry.totals),
      knownCount: entry.knownCount,
      unknownCount: entry.unknownCount,
    }))
    .sort((a, b) => (a.currency < b.currency ? -1 : 1));
  return { currencies, knownCount, unknownCount };
}

/** Compose a scope's token totals hierarchically (same policy as costs). */
function composeTokens(children: readonly TokenTotals[]): TokenTotals {
  const composeField = (fields: readonly TokenFieldTotals[]): TokenFieldTotals => {
    const totals: number[] = [];
    let knownCount = 0;
    let unknownCount = 0;
    let overflowed = false;
    for (const field of fields) {
      knownCount += field.knownCount;
      unknownCount += field.unknownCount;
      if (field.knownCount > 0 && field.total === null) {
        overflowed = true;
      } else if (field.total !== null) {
        totals.push(field.total);
      }
    }
    return {
      total: overflowed ? null : canonicalSum(totals),
      knownCount,
      unknownCount,
    };
  };
  return {
    prompt: composeField(children.map((child) => child.prompt)),
    completion: composeField(children.map((child) => child.completion)),
    total: composeField(children.map((child) => child.total)),
  };
}

/**
 * Validate replay ownership across runs: a durable `event_id` /
 * `invocation_id` belongs to exactly ONE run. The same id under two
 * different runs is conflicting ownership — REJECTED (the projection
 * throws instead of emitting views where a child counts a record the
 * parent drops). Same-run duplicates are replays (deduplicated later).
 * The error names the lexicographically smallest conflicting id so the
 * rejection is deterministic regardless of input order.
 */
function assertOwnership(runs: readonly ProjectedRunInput[]): void {
  // One input row per durable run ID: two rows with the same runId would
  // project TWO tasks and double every piece of evidence (and could place
  // one run under two projects). Rejected deterministically (the
  // lexicographically smallest duplicated id), whatever the projects.
  const runIdCounts = new Map<string, number>();
  for (const run of runs) {
    runIdCounts.set(run.runId, (runIdCounts.get(run.runId) ?? 0) + 1);
  }
  const duplicatedRunIds = [...runIdCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([runId]) => runId)
    .sort();
  if (duplicatedRunIds.length > 0) {
    throw new Error(
      `metrics projection: duplicate run input ${duplicatedRunIds[0]} — one input per durable run ID`,
    );
  }
  const eventOwners = new Map<string, Set<string>>();
  const invocationOwners = new Map<string, Set<string>>();
  for (const run of runs) {
    for (const event of run.events) {
      const owners = eventOwners.get(event.eventId) ?? new Set<string>();
      owners.add(run.runId);
      eventOwners.set(event.eventId, owners);
    }
    for (const invocation of run.invocations) {
      const owners = invocationOwners.get(invocation.invocationId) ?? new Set<string>();
      owners.add(run.runId);
      invocationOwners.set(invocation.invocationId, owners);
    }
  }
  const conflicts: string[] = [];
  for (const [id, owners] of [...eventOwners, ...invocationOwners].sort((a, b) =>
    a[0] < b[0] ? -1 : 1,
  )) {
    if (owners.size > 1) {
      conflicts.push(id);
    }
  }
  if (conflicts.length > 0) {
    throw new Error(
      `metrics projection: conflicting replay ownership of ${conflicts[0]} (claimed by multiple runs) — refusing to emit views that cannot reconcile`,
    );
  }
}

function clipRangeMs(start: number, end: number, lo: number, hi: number): [number, number] | null {
  const a = Math.max(start, lo);
  const b = Math.min(end, hi);
  return b > a ? [a, b] : null;
}

function projectTask(run: ProjectedRunInput, now: string, window?: MetricsWindow): TaskMetrics {
  const nowMs = Date.parse(now);
  const derived = derivePhaseIntervals(run.transitions, run.createdAt);
  const bounded = applyInterruption(derived, run.lastConfirmedActivityAt);
  // ELAPSED (ADR 0009 rule 3) comes from the run LIFECYCLE: creation to
  // the terminal transition, or to `now` for a NON-TERMINAL run — an
  // interrupted run is non-terminal, so its elapsed still extends to now.
  // Only the interrupted phase's ACTIVE time is capped at the last
  // confirmed activity (rule 5) and the retry waits are excluded from the
  // review phase's active time (rule 4) — both via the bounded/split
  // intervals. PARTIAL is true when either derivation marks it (an open
  // lifecycle interval or an interrupted/wait-split active interval).
  const lifecycleMetrics = computeRunTimeMetrics(derived, run.createdAt, now);
  const splitMetrics = computeRunTimeMetrics(
    excludeRetryWaits(bounded, run.retryWaits ?? [], nowMs),
    run.createdAt,
    now,
  );
  const distinctInvocations = deduplicateInvocations(run.invocations);
  const splitIntervals = excludeRetryWaits(bounded, run.retryWaits ?? [], nowMs);
  // Window clipping: when a half-open window is requested, elapsed/active
  // intervals are clipped to it and receipts are attributed once by
  // recordedAt, so adjacent windows never double-count.
  const lo = window?.from !== undefined ? Date.parse(window.from) : -Infinity;
  const hi = window?.to !== undefined ? Date.parse(window.to) : Infinity;
  const hasWindow = Number.isFinite(lo) || Number.isFinite(hi);
  const rawElapsedEnd = Date.parse(run.createdAt) + lifecycleMetrics.elapsedMs;
  const clippedElapsed = hasWindow
    ? clipRangeMs(Date.parse(run.createdAt), rawElapsedEnd, lo, hi)
    : [Date.parse(run.createdAt), rawElapsedEnd];
  const clippedActive = splitIntervals
    .filter((interval) => interval.activity === 'active')
    .flatMap((interval) => {
      const range = hasWindow
        ? clipRangeMs(Date.parse(interval.startedAt), Date.parse(interval.endedAt ?? now), lo, hi)
        : [Date.parse(interval.startedAt), Date.parse(interval.endedAt ?? now)];
      return range
        ? [
            {
              startedAt: new Date(range[0]).toISOString(),
              endedAt: new Date(range[1]).toISOString(),
            },
          ]
        : [];
    })
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  const windowedInvocations = hasWindow
    ? distinctInvocations.filter((invocation) => {
        const recordedAt = invocation.usage.recordedAt;
        if (recordedAt === undefined) {
          return true;
        }
        const ms = Date.parse(recordedAt);
        return ms >= lo && ms < hi;
      })
    : distinctInvocations;
  return {
    runId: run.runId,
    projectId: run.projectId,
    createdAt: run.createdAt,
    time: {
      elapsedMs: clippedElapsed ? clippedElapsed[1] - clippedElapsed[0] : 0,
      activeMs: hasWindow
        ? clippedActive.reduce(
            (sum, interval) =>
              sum + (Date.parse(interval.endedAt) - Date.parse(interval.startedAt)),
            0,
          )
        : splitMetrics.activeMs,
      partial: lifecycleMetrics.partial || splitMetrics.partial,
      elapsedInterval: {
        startedAt: clippedElapsed ? new Date(clippedElapsed[0]).toISOString() : run.createdAt,
        endedAt: clippedElapsed
          ? new Date(clippedElapsed[1]).toISOString()
          : new Date(rawElapsedEnd).toISOString(),
      },
      activeIntervals: clippedActive,
    },
    counts: countDeduplicatedEvents(run.events),
    costs: aggregateCosts(windowedInvocations.map((invocation) => invocation.usage)),
    tokens: aggregateTokens(windowedInvocations),
  };
}

function sumScopes(
  projectId: string | undefined,
  tasks: readonly TaskMetrics[],
  costs: readonly CostAggregation[],
  tokens: readonly TokenTotals[],
): ScopeMetrics {
  const counts = { reviewCycles: 0, workerHandoffs: 0, retries: 0 };
  for (const task of tasks) {
    counts.reviewCycles += task.counts.reviewCycles;
    counts.workerHandoffs += task.counts.workerHandoffs;
    counts.retries += task.counts.retries;
  }
  return {
    ...(projectId !== undefined ? { projectId } : {}),
    runCount: tasks.length,
    elapsedMs: tasks.reduce((sum, task) => sum + task.time.elapsedMs, 0),
    activeMs: tasks.reduce((sum, task) => sum + task.time.activeMs, 0),
    partialRunCount: tasks.filter((task) => task.time.partial).length,
    counts,
    costs: composeCosts(costs),
    tokens: composeTokens(tokens),
  };
}

/**
 * Build the task / project / global metrics projection from the durable
 * run inputs. `now` bounds open intervals (an ongoing run's elapsed/active
 * time extends to it). Deterministic: tasks sorted by runId, projects by
 * projectId, and every level re-derived from the input records. Conflicting
 * cross-run replay ownership is rejected (see {@link assertOwnership}).
 */
export function projectMetrics(
  runs: readonly ProjectedRunInput[],
  now: string,
  window?: MetricsWindow,
): MetricsProjection {
  assertOwnership(runs);
  const tasks = runs
    .map((run) => projectTask(run, now, window))
    .sort((a, b) => (a.runId < b.runId ? -1 : 1));

  const projectIds = new Set<string>();
  for (const run of runs) {
    projectIds.add(run.projectId);
  }
  const projects: ScopeMetrics[] = [];
  const projectScopes: ScopeMetrics[] = [];
  for (const projectId of [...projectIds].sort()) {
    const groupTasks = tasks.filter((task) => task.projectId === projectId);
    const scope = sumScopes(
      projectId,
      groupTasks,
      groupTasks.map((task) => task.costs),
      groupTasks.map((task) => task.tokens),
    );
    projects.push(scope);
    projectScopes.push(scope);
  }

  const global = sumScopes(
    undefined,
    tasks,
    projectScopes.map((scope) => scope.costs),
    projectScopes.map((scope) => scope.tokens),
  );

  return { tasks, projects, global };
}
