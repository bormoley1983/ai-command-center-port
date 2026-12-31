/**
 * D6b — History (S07) dimensions over the durable projection.
 *
 * Pure derivations from `ProjectedRunInput[]` + `TaskMetrics[]` (ADR 0009
 * derivation principle: no parallel persisted state). Dimensions:
 * Agent (invocation role), Service (service instance), Hour/day buckets
 * in the SELECTED time zone, Work time (elapsed / active / aggregate
 * worker time kept separate), Tokens per model with cache statistics
 * shown ONLY when recorded, and top tasks by elapsed or reported tokens.
 *
 * Time rules: all inputs are UTC instants; buckets are local to the
 * selected zone and repeated daylight-saving hours are separated by
 * UTC offset (the offset is part of the bucket key). Ranges elsewhere
 * in the filters layer are half-open `[from, to)`.
 */
import type {
  ProjectedInvocation,
  ProjectedRunInput,
  TaskMetrics,
  TokenFieldTotals,
  TokenTotals,
} from './projection.js';

export function validateTimeZone(timeZone: string): boolean {
  if (timeZone === '') {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export interface LocalParts {
  date: string; // YYYY-MM-DD
  hour: number; // 0-23
  /** UTC offset label, e.g. '-04:00'. */
  offset: string;
}

function offsetLabel(ms: number, timeZone: string): string {
  // Offset of the zone at instant `ms`: format in zone, re-parse as UTC,
  // difference is the offset.
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const diffMin = Math.round((asUtc - ms) / 60000);
  const sign = diffMin < 0 ? '-' : '+';
  const abs = Math.abs(diffMin);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    offset: offsetLabel(ms, timeZone),
  };
}

/** UTC instant of local midnight for `date` in `timeZone` (binary search). */
function localMidnightUtcMs(date: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  let lo = Date.UTC(y, m - 1, d - 1, 12);
  let hi = Date.UTC(y, m - 1, d + 1, 12);
  // Find instant whose local date == `date`: bisect on localParts date.
  for (let i = 0; i < 40; i++) {
    const mid = Math.floor((lo + hi) / 2);
    if (localParts(mid, timeZone).date < date) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

function validToken(value: number | null | undefined): value is number {
  return (
    value !== undefined &&
    value !== null &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function field(values: readonly (number | null | undefined)[]): TokenFieldTotals {
  const known = values.filter(validToken);
  return {
    total: known.length === 0 ? null : known.reduce((a, b) => a + b, 0),
    knownCount: known.length,
    unknownCount: values.length - known.length,
  };
}

function distinctInvocations(invocations: readonly ProjectedInvocation[]): ProjectedInvocation[] {
  const seen = new Set<string>();
  return invocations.filter((inv) => {
    if (seen.has(inv.invocationId)) {
      return false;
    }
    seen.add(inv.invocationId);
    return true;
  });
}

function tokensOf(invocations: readonly ProjectedInvocation[]): TokenTotals {
  const distinct = distinctInvocations(invocations);
  return {
    prompt: field(distinct.map((i) => i.usage.promptTokens)),
    completion: field(distinct.map((i) => i.usage.completionTokens)),
    total: field(distinct.map((i) => i.usage.totalTokens)),
  };
}

export interface DayBucket {
  date: string;
  offset: string;
  runIds: string[];
  runCount: number;
  elapsedMs: number;
  activeMs: number;
  /** Half-open UTC range [startUtc, endUtc) for this local day. */
  startUtc: string;
  endUtc: string;
}

export function bucketByDay(tasks: readonly TaskMetrics[], timeZone: string): DayBucket[] {
  const byKey = new Map<string, DayBucket>();
  for (const task of tasks) {
    const ms = Date.parse(task.createdAt);
    if (!Number.isFinite(ms)) {
      continue;
    }
    const parts = localParts(ms, timeZone);
    const key = `${parts.date}@${parts.offset}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      const start = localMidnightUtcMs(parts.date, timeZone);
      // Next local day: advance UTC by 24h then resolve its local date.
      const nextDate = localParts(start + 86400000, timeZone).date;
      bucket = {
        date: parts.date,
        offset: parts.offset,
        runIds: [],
        runCount: 0,
        elapsedMs: 0,
        activeMs: 0,
        startUtc: new Date(start).toISOString(),
        endUtc: new Date(localMidnightUtcMs(nextDate, timeZone)).toISOString(),
      };
      byKey.set(key, bucket);
    }
    bucket.runIds.push(task.runId);
    bucket.runCount += 1;
    bucket.elapsedMs += task.time.elapsedMs;
    bucket.activeMs += task.time.activeMs;
  }
  return [...byKey.values()].sort((a, b) => (a.startUtc < b.startUtc ? -1 : 1));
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

export function bucketByHour(tasks: readonly TaskMetrics[], timeZone: string): HourBucket[] {
  const byKey = new Map<string, HourBucket>();
  for (const task of tasks) {
    const ms = Date.parse(task.createdAt);
    if (!Number.isFinite(ms)) {
      continue;
    }
    const parts = localParts(ms, timeZone);
    const key = `${parts.date}T${parts.hour}@${parts.offset}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        date: parts.date,
        hour: parts.hour,
        offset: parts.offset,
        runIds: [],
        runCount: 0,
        elapsedMs: 0,
        activeMs: 0,
      };
      byKey.set(key, bucket);
    }
    bucket.runIds.push(task.runId);
    bucket.runCount += 1;
    bucket.elapsedMs += task.time.elapsedMs;
    bucket.activeMs += task.time.activeMs;
  }
  return [...byKey.values()].sort((a, b) =>
    a.date === b.date
      ? a.hour - b.hour || (a.offset < b.offset ? -1 : 1)
      : a.date < b.date
        ? -1
        : 1,
  );
}

export function topTasks(
  tasks: readonly TaskMetrics[],
  by: 'elapsed' | 'tokens',
  limit = 5,
): TaskMetrics[] {
  const key = (t: TaskMetrics): number =>
    by === 'elapsed' ? t.time.elapsedMs : (t.tokens.total.total ?? -1);
  return [...tasks].sort((a, b) => key(b) - key(a) || (a.runId < b.runId ? -1 : 1)).slice(0, limit);
}

export interface WorkTimeSummary {
  /** Null: runs carry no elapsed evidence (tasks carry it). */
  elapsedMs: number | null;
  /** Sum of ACTIVE intervals from tasks, when tasks are supplied. */
  activeMs: number | null;
  /** Sum of distinct-invocation durations; overlapping workers sum separately. */
  aggregateWorkerMs: number;
  invocationCount: number;
  unknownDurationCount: number;
}

export function workTime(runs: readonly ProjectedRunInput[], _now: string): WorkTimeSummary {
  let aggregateWorkerMs = 0;
  let invocationCount = 0;
  let unknownDurationCount = 0;
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations)) {
      invocationCount += 1;
      const start = inv.startedAt ? Date.parse(inv.startedAt) : NaN;
      const end = inv.endedAt ? Date.parse(inv.endedAt) : NaN;
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        aggregateWorkerMs += end - start;
      } else {
        unknownDurationCount += 1;
      }
    }
  }
  return {
    elapsedMs: null,
    activeMs: null,
    aggregateWorkerMs,
    invocationCount,
    unknownDurationCount,
  };
}

export interface ModelTokens {
  model: string;
  tokens: TokenTotals;
  /** Present ONLY when at least one distinct invocation recorded cache tokens. */
  cache: {
    readTokens: number;
    writeTokens: number;
    knownCount: number;
    unknownCount: number;
  } | null;
}

export function tokensByModel(runs: readonly ProjectedRunInput[]): ModelTokens[] {
  const byModel = new Map<string, ProjectedInvocation[]>();
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations)) {
      const model = inv.model ?? 'unknown';
      const list = byModel.get(model) ?? [];
      list.push(inv);
      byModel.set(model, list);
    }
  }
  return [...byModel.entries()]
    .map(([model, invocations]) => {
      const cacheKnown = invocations.filter(
        (i) => validToken(i.usage.cacheReadTokens) || validToken(i.usage.cacheWriteTokens),
      );
      const cache =
        cacheKnown.length === 0
          ? null
          : {
              readTokens: cacheKnown.reduce(
                (a, i) => a + (validToken(i.usage.cacheReadTokens) ? i.usage.cacheReadTokens : 0),
                0,
              ),
              writeTokens: cacheKnown.reduce(
                (a, i) => a + (validToken(i.usage.cacheWriteTokens) ? i.usage.cacheWriteTokens : 0),
                0,
              ),
              knownCount: cacheKnown.length,
              unknownCount: invocations.length - cacheKnown.length,
            };
      return { model, tokens: tokensOf(invocations), cache };
    })
    .sort((a, b) => (a.model < b.model ? -1 : 1));
}

export interface DimensionGroup {
  key: string;
  invocationCount: number;
  runCount: number;
  tokenTotal: number | null;
  knownTokenCount: number;
  unknownTokenCount: number;
}

function groupBy(
  runs: readonly ProjectedRunInput[],
  pick: (inv: ProjectedInvocation) => string | null | undefined,
): DimensionGroup[] {
  const byKey = new Map<string, { invocations: ProjectedInvocation[]; runIds: Set<string> }>();
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations)) {
      const picked = pick(inv);
      const key = picked === undefined || picked === null || picked === '' ? 'unknown' : picked;
      const entry = byKey.get(key) ?? { invocations: [], runIds: new Set<string>() };
      entry.invocations.push(inv);
      entry.runIds.add(run.runId);
      byKey.set(key, entry);
    }
  }
  return [...byKey.entries()]
    .map(([key, entry]) => {
      const totals = tokensOf(entry.invocations);
      return {
        key,
        invocationCount: entry.invocations.length,
        runCount: entry.runIds.size,
        tokenTotal: totals.total.total,
        knownTokenCount: totals.total.knownCount,
        unknownTokenCount: totals.total.unknownCount,
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

export interface Dimensions {
  timeZone: string;
  days: DayBucket[];
  hours: HourBucket[];
  byAgent: DimensionGroup[];
  byService: DimensionGroup[];
  byModel: ModelTokens[];
  workTime: WorkTimeSummary & { elapsedMs: number; activeMs: number; partialRunCount: number };
  topByElapsed: TaskMetrics[];
  topByTokens: TaskMetrics[];
}

export function buildDimensions(
  runs: readonly ProjectedRunInput[],
  tasks: readonly TaskMetrics[],
  timeZone: string,
  now: string,
): Dimensions {
  const wt = workTime(runs, now);
  return {
    timeZone,
    days: bucketByDay(tasks, timeZone),
    hours: bucketByHour(tasks, timeZone),
    byAgent: groupBy(runs, (inv) => inv.agent),
    byService: groupBy(runs, (inv) => inv.service),
    byModel: tokensByModel(runs),
    workTime: {
      ...wt,
      elapsedMs: tasks.reduce((a, t) => a + t.time.elapsedMs, 0),
      activeMs: tasks.reduce((a, t) => a + t.time.activeMs, 0),
      partialRunCount: tasks.filter((t) => t.time.partial).length,
    },
    topByElapsed: topTasks(tasks, 'elapsed'),
    topByTokens: topTasks(tasks, 'tokens'),
  };
}
