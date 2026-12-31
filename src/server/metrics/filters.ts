/**
 * F5-4 metrics — filters over the projections (plan F5-4 slice 7,
 * spec M0-10: "Add project, time, model and outcome filters").
 *
 * Pure query/filter logic over the slice-5 projection inputs and the
 * slice-6 flow-issue rows. Reading durable state is the adapter's job
 * (`src/server/metrics/adapter.ts`); serving it is the routes layer's
 * job (`src/server/routes/metrics.ts`) — this module only decides WHAT
 * matches.
 *
 * EVIDENCE-ONLY RULES (the M0-10 contract, "show only evidence actually
 * available"):
 * - The OUTCOME filter matches a run only when the run carries outcome
 *   evidence (`outcome` set — the adapter supplies the terminal state);
 *   an open or unevidenced run never matches ANY outcome filter.
 * - The MODEL filter narrows a run's INVOCATIONS (only invocations with
 *   matching model evidence contribute) but NEVER drops the run itself:
 *   time and event evidence are not invocation evidence, so a run with
 *   zero matching invocations stays visible (its costs/tokens simply
 *   have no contributors).
 * - The flow-issue PROJECT filter matches only rows whose run is in the
 *   run->project map; a row whose run is unattributable never matches a
 *   project filter. The time window uses the row's opening-or-resolution
 *   evidence; a row without a parseable timestamp never matches a time
 *   filter.
 *
 * STRICT QUERY CONTRACT: `parseMetricsFilters` refuses unknown query
 * parameters (no silent typos), array values (repeated keys), empty
 * values and unparseable date bounds — each with the typed 400
 * {@link MetricsFilterError} the F0 error contract maps.
 */
import type { ProjectedRunInput, TaskMetrics } from './projection.js';
import type { FlowIssueViewRow } from './flow-issues.js';
import { validateTimeZone } from './dimensions.js';

/** The typed 400 the filter layer throws (the F0 error contract maps it). */
export class MetricsFilterError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'MetricsFilterError';
  }
}

/** The parsed, validated projection filters. */
export interface MetricsFilters {
  /** Exact project match. */
  projectId?: string;
  /** Inclusive lower bound over the run's creation time (ISO). */
  from?: string;
  /** EXCLUSIVE upper bound over the run's creation time (half-open [from, to)). */
  to?: string;
  /** Invocation route model (narrows invocations, never runs). */
  model?: string;
  /** Exact run-outcome match (terminal-state evidence only). */
  outcome?: string;
  /** D6b: invocation agent/role (narrows invocations, never runs). */
  agent?: string;
  /** D6b: service instance (narrows invocations, never runs). */
  service?: string;
  /** D6b: exact run id (task deep link). */
  runId?: string;
  /** D6b: IANA time zone for day/hour bucketing. */
  timeZone?: string;
}

/** The known projection filter query parameters. */
const PROJECTION_FILTER_KEYS = [
  'projectId',
  'from',
  'to',
  'model',
  'outcome',
  'agent',
  'service',
  'runId',
  'timeZone',
] as const;

/** The date-bounded filter parameters (must parse as timestamps). */
const DATE_BOUND_KEYS = new Set<string>(['from', 'to']);

/**
 * Parse + validate the projection filter query. Strict: unknown
 * parameters, array values, empty values and unparseable date bounds
 * are refused with the typed 400 — a filter never silently degrades.
 */
export function parseMetricsFilters(query: unknown): MetricsFilters {
  const filters: MetricsFilters = {};
  if (query === undefined || query === null) {
    return filters;
  }
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new MetricsFilterError('metrics filters must be a query object');
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(PROJECTION_FILTER_KEYS as readonly string[]).includes(key)) {
      throw new MetricsFilterError(`unknown metrics filter parameter '${key}'`);
    }
    const value = record[key];
    if (typeof value !== 'string') {
      throw new MetricsFilterError(`metrics filter '${key}' must be a single string value`);
    }
    if (value === '') {
      throw new MetricsFilterError(`metrics filter '${key}' must not be empty`);
    }
    if (DATE_BOUND_KEYS.has(key) && !Number.isFinite(Date.parse(value))) {
      throw new MetricsFilterError(
        `metrics filter '${key}' must be a valid date bound, got '${value}'`,
      );
    }
    if (key === 'timeZone' && !validateTimeZone(value)) {
      throw new MetricsFilterError(
        `metrics filter 'timeZone' must be a valid IANA zone, got '${value}'`,
      );
    }
    (filters as Record<string, string>)[key] = value;
  }
  return filters;
}

/** Inclusive window check over a run's creation time (evidence-only). */
function withinCreationWindow(
  createdAt: string,
  from: string | undefined,
  to: string | undefined,
): boolean {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) {
    return false; // no parseable creation evidence -> never matches a window
  }
  if (from !== undefined && createdMs < Date.parse(from)) {
    return false;
  }
  if (to !== undefined && createdMs >= Date.parse(to)) {
    return false; // half-open [from, to)
  }
  return true;
}

/**
 * Apply the filters to the projection inputs. Runs are selected by
 * project / creation window / outcome; the model filter narrows each
 * surviving run's invocations (runs are never dropped by it). The input
 * order is preserved (the projection re-sorts deterministically).
 */
export function applyMetricsFilters(
  runs: readonly ProjectedRunInput[],
  filters: MetricsFilters,
): readonly ProjectedRunInput[] {
  let selected = runs;
  if (filters.projectId !== undefined) {
    selected = selected.filter((run) => run.projectId === filters.projectId);
  }
  if (filters.from !== undefined || filters.to !== undefined) {
    selected = selected.filter((run) =>
      withinCreationWindow(run.createdAt, filters.from, filters.to),
    );
  }
  if (filters.outcome !== undefined) {
    // Evidence-only: `outcome` absent/null never equals the filter.
    selected = selected.filter((run) => run.outcome === filters.outcome);
  }
  if (filters.runId !== undefined) {
    selected = selected.filter((run) => run.runId === filters.runId);
  }
  const narrow = (
    field: 'model' | 'agent' | 'service',
    wanted: string,
  ): readonly ProjectedRunInput[] =>
    selected.map((run) => ({
      ...run,
      invocations: run.invocations.filter((invocation) => invocation[field] === wanted),
    }));
  if (filters.model !== undefined) {
    selected = narrow('model', filters.model);
  }
  if (filters.agent !== undefined) {
    selected = narrow('agent', filters.agent);
  }
  if (filters.service !== undefined) {
    selected = narrow('service', filters.service);
  }
  return selected;
}

/** The parsed, validated flow-issue filters. */
export interface FlowIssueFilters {
  projectId?: string;
  from?: string;
  to?: string;
}

/** The known flow-issue filter query parameters. */
const FLOW_ISSUE_FILTER_KEYS = ['projectId', 'from', 'to'] as const;

/**
 * Parse + validate the flow-issue filter query (same strict contract as
 * the projection filters).
 */
export function parseFlowIssueFilters(query: unknown): FlowIssueFilters {
  const filters: FlowIssueFilters = {};
  if (query === undefined || query === null) {
    return filters;
  }
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new MetricsFilterError('flow-issue filters must be a query object');
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(FLOW_ISSUE_FILTER_KEYS as readonly string[]).includes(key)) {
      throw new MetricsFilterError(`unknown flow-issue filter parameter '${key}'`);
    }
    const value = record[key];
    if (typeof value !== 'string') {
      throw new MetricsFilterError(`flow-issue filter '${key}' must be a single string value`);
    }
    if (value === '') {
      throw new MetricsFilterError(`flow-issue filter '${key}' must not be empty`);
    }
    if (DATE_BOUND_KEYS.has(key) && !Number.isFinite(Date.parse(value))) {
      throw new MetricsFilterError(
        `flow-issue filter '${key}' must be a valid date bound, got '${value}'`,
      );
    }
    (filters as Record<string, string>)[key] = value;
  }
  return filters;
}

/**
 * Filter the flow-issue view rows: project via the run->project map
 * (evidence-only — a row whose run is not in the map never matches a
 * project filter), time over the row's opening-or-resolution evidence
 * (a row without a parseable timestamp never matches a time filter).
 */
export function filterFlowIssueRows(
  rows: readonly FlowIssueViewRow[],
  filters: FlowIssueFilters,
  runProject: ReadonlyMap<string, string>,
): readonly FlowIssueViewRow[] {
  // Strict bound validation (the same typed 400 as the parsers — a
  // direct caller can never smuggle an unparseable bound).
  for (const [key, bound] of [
    ['from', filters.from],
    ['to', filters.to],
  ] as const) {
    if (bound !== undefined && !Number.isFinite(Date.parse(bound))) {
      throw new MetricsFilterError(
        `flow-issue filter '${key}' must be a valid date bound, got '${bound}'`,
      );
    }
  }
  let selected = rows;
  if (filters.projectId !== undefined) {
    selected = selected.filter((row) => runProject.get(row.runId) === filters.projectId);
  }
  if (filters.from !== undefined || filters.to !== undefined) {
    const fromMs = filters.from !== undefined ? Date.parse(filters.from) : Number.NEGATIVE_INFINITY;
    const toMs = filters.to !== undefined ? Date.parse(filters.to) : Number.POSITIVE_INFINITY;
    selected = selected.filter((row) => {
      const evidence = row.openedAt ?? row.resolvedAt;
      if (evidence === null) {
        return false; // no timestamp evidence -> never matches a time filter
      }
      const atMs = Date.parse(evidence);
      return Number.isFinite(atMs) && atMs >= fromMs && atMs < toMs; // half-open [from, to)
    });
  }
  return selected;
}

export function taskOverlapsWindow(task: TaskMetrics, from?: string, to?: string): boolean {
  if (from === undefined && to === undefined) {
    return true;
  }
  const iv = task.time.elapsedInterval;
  const start = iv ? Date.parse(iv.startedAt) : Date.parse(task.createdAt);
  const end = iv ? Date.parse(iv.endedAt) : start + task.time.elapsedMs;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return false;
  }
  // Half-open overlap of [start, end) with [from, to).
  if (from !== undefined && end <= Date.parse(from)) {
    return false;
  }
  if (to !== undefined && start >= Date.parse(to)) {
    return false;
  }
  return true;
}
