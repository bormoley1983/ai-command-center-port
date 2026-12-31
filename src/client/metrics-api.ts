/**
 * Typed fetch wrappers around the F5-4 metrics API (slice 8).
 *
 * READ-ONLY surface: plain same-origin GETs (the server enforces the
 * session guard; CSRF/idempotency guard mutations, of which there are
 * none). The shapes mirror the server's projection/output types
 * (src/server/metrics/projection.ts + flow-issues.ts) — `null` totals
 * are UNKNOWN (never zero-as-fact) and `partial` flags durations that
 * are not complete fact.
 */

export interface CurrencyCostTotals {
  currency: string;
  /** The canonical sum of KNOWN values, or null (UNKNOWN/overflow). */
  total: number | null;
  knownCount: number;
  unknownCount: number;
}

export interface CostAggregation {
  currencies: CurrencyCostTotals[];
  knownCount: number;
  unknownCount: number;
}

export interface TokenFieldTotals {
  total: number | null;
  knownCount: number;
  unknownCount: number;
}

export interface TokenTotals {
  prompt: TokenFieldTotals;
  completion: TokenFieldTotals;
  total: TokenFieldTotals;
}

export interface EventCounts {
  reviewCycles: number;
  workerHandoffs: number;
  retries: number;
}

export interface TimeView {
  elapsedMs: number;
  activeMs: number;
  /** PARTIAL: the duration is not complete fact (open/interrupted). */
  partial: boolean;
}

export interface TaskMetrics {
  runId: string;
  projectId: string;
  time: TimeView;
  counts: EventCounts;
  costs: CostAggregation;
  tokens: TokenTotals;
}

export interface ScopeMetrics {
  projectId?: string;
  runCount: number;
  elapsedMs: number;
  activeMs: number;
  partialRunCount: number;
  counts: EventCounts;
  costs: CostAggregation;
  tokens: TokenTotals;
}

export interface MetricsProjection {
  tasks: TaskMetrics[];
  projects: ScopeMetrics[];
  global: ScopeMetrics;
  dimensions?: Dimensions;
}

export interface DimensionGroup {
  key: string;
  invocationCount: number;
  runCount: number;
  tokenTotal: number | null;
  knownTokenCount: number;
  unknownTokenCount: number;
}

export interface ModelTokens {
  model: string;
  tokens: TokenTotals;
  cache: {
    readTokens: number;
    writeTokens: number;
    knownCount: number;
    unknownCount: number;
  } | null;
}

export interface DayBucket {
  date: string;
  offset: string;
  runIds: string[];
  runCount: number;
  elapsedMs: number;
  activeMs: number;
  startUtc: string;
  endUtc: string;
}

export interface HourBucket {
  date: string;
  hour: number;
  offset: string;
  runIds: string[];
  runCount: number;
  elapsedMs: number;
  activeMs: number;
}

export interface Dimensions {
  timeZone: string;
  days: DayBucket[];
  hours: HourBucket[];
  byAgent: DimensionGroup[];
  byService: DimensionGroup[];
  byModel: ModelTokens[];
  workTime: {
    elapsedMs: number;
    activeMs: number;
    aggregateWorkerMs: number;
    invocationCount: number;
    unknownDurationCount: number;
    partialRunCount: number;
  };
  topByElapsed: TaskMetrics[];
  topByTokens: TaskMetrics[];
}

export interface FlowIssueRow {
  runId: string;
  type: string;
  issueId: string | null;
  openedAt: string | null;
  status: 'open' | 'resolved';
  resolvedAt: string | null;
  resolution: string | null;
  reason: string | null;
}

export interface FlowIssueResponse {
  issues: FlowIssueRow[];
}

/** Projection filter query (the server's strict contract). */
export interface ProjectionFilters {
  projectId?: string;
  from?: string;
  to?: string;
  model?: string;
  outcome?: string;
  agent?: string;
  service?: string;
  runId?: string;
  timeZone?: string;
}

/** Flow-issue filter query. */
export interface FlowIssueFilters {
  projectId?: string;
  from?: string;
  to?: string;
}

export class MetricsApiError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'MetricsApiError';
    this.statusCode = statusCode;
  }
}

function buildQuery(filters: object | undefined): string {
  if (filters === undefined) {
    return '';
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters as Record<string, string | undefined>)) {
    if (value !== undefined) {
      params.set(key, value);
    }
  }
  const qs = params.toString();
  return qs === '' ? '' : `?${qs}`;
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) {
    throw new MetricsApiError(
      `metrics request failed with status ${response.status}`,
      response.status,
    );
  }
  return (await response.json()) as T;
}

export function fetchMetricsProjection(filters?: ProjectionFilters): Promise<MetricsProjection> {
  return getJson<MetricsProjection>(`/api/v1/metrics/projection${buildQuery(filters)}`);
}

export function fetchFlowIssues(filters?: FlowIssueFilters): Promise<FlowIssueResponse> {
  return getJson<FlowIssueResponse>(`/api/v1/metrics/flow-issues${buildQuery(filters)}`);
}
