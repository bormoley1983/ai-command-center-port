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

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();
const offsetCache = new Map<string, string>();
function offsetLabel(ms: number, timeZone: string): string {
  const cacheKey = `${timeZone}|${ms}`;
  const cached = offsetCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  // Offset of the zone at instant `ms`: format in zone, re-parse as UTC,
  // difference is the offset.
  let fmt = offsetFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    offsetFormatters.set(timeZone, fmt);
  }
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
  const label = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  offsetCache.set(cacheKey, label);
  return label;
}

const localPartsFormatters = new Map<string, Intl.DateTimeFormat>();
export function localParts(ms: number, timeZone: string): LocalParts {
  let fmt = localPartsFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    localPartsFormatters.set(timeZone, fmt);
  }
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
  let lo = Date.UTC(y, m - 1, d - 1, 0);
  let hi = Date.UTC(y, m - 1, d + 2, 0);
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

export interface HourBucket {
  date: string;
  hour: number;
  offset: string;
  runIds: string[];
  runCount: number;
  elapsedMs: number;
  activeMs: number;
}

function overlapMs(start: number, end: number, lo: number, hi: number): number {
  return Math.max(0, Math.min(end, hi) - Math.max(start, lo));
}

function nextDateStr(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

interface IntervalWindow {
  elapsed: [number, number] | null;
  active: Array<[number, number]>;
}

/** Canonical intervals for clipping; falls back to creation-anchored
 * totals when interval evidence is absent (legacy fixtures). */
function windowsOf(task: TaskMetrics): IntervalWindow {
  if (task.time.elapsedInterval) {
    const s = Date.parse(task.time.elapsedInterval.startedAt);
    const e = Date.parse(task.time.elapsedInterval.endedAt);
    return {
      elapsed: Number.isFinite(s) && Number.isFinite(e) && e >= s ? [s, e] : null,
      active: (task.time.activeIntervals ?? []).flatMap((iv) => {
        const a = Date.parse(iv.startedAt);
        const b = Date.parse(iv.endedAt);
        return Number.isFinite(a) && Number.isFinite(b) && b >= a
          ? [[a, b] as [number, number]]
          : [];
      }),
    };
  }
  const created = Date.parse(task.createdAt);
  return Number.isFinite(created)
    ? { elapsed: [created, created + task.time.elapsedMs], active: [] }
    : { elapsed: null, active: [] };
}

export function bucketByDay(tasks: readonly TaskMetrics[], timeZone: string): DayBucket[] {
  const byKey = new Map<string, DayBucket>();
  const add = (
    date: string,
    start: number,
    end: number,
    task: TaskMetrics,
    w: IntervalWindow,
  ): void => {
    const key = `${date}@${localParts(start, timeZone).offset}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        date,
        offset: localParts(start, timeZone).offset,
        runIds: [],
        runCount: 0,
        elapsedMs: 0,
        activeMs: 0,
        startUtc: new Date(start).toISOString(),
        endUtc: new Date(end).toISOString(),
      };
      byKey.set(key, bucket);
    }
    if (w.elapsed) {
      const clipped = overlapMs(w.elapsed[0], w.elapsed[1], start, end);
      if (clipped > 0) {
        if (!bucket.runIds.includes(task.runId)) {
          bucket.runIds.push(task.runId);
          bucket.runCount += 1;
        }
        bucket.elapsedMs += clipped;
      }
    }
    for (const [a, b] of w.active) {
      bucket.activeMs += overlapMs(a, b, start, end);
    }
  };
  for (const task of tasks) {
    const w = windowsOf(task);
    if (!w.elapsed) {
      continue;
    }
    // Walk local calendar days from the elapsed start's local date while
    // the day's UTC start is before the elapsed end; resolve each day's
    // boundaries independently (calendar-day advance, never +24h).
    let date = localParts(w.elapsed[0], timeZone).date;
    for (;;) {
      const start = localMidnightUtcMs(date, timeZone);
      if (start >= w.elapsed[1]) {
        break;
      }
      const end = localMidnightUtcMs(nextDateStr(date), timeZone);
      add(date, start, end, task, w);
      date = nextDateStr(date);
    }
  }
  return [...byKey.values()].sort((a, b) => (a.startUtc < b.startUtc ? -1 : 1));
}

const hourBoundaryFormatters = new Map<string, Intl.DateTimeFormat>();
function isHourBoundary(ms: number, timeZone: string): boolean {
  let fmt = hourBoundaryFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    hourBoundaryFormatters.set(timeZone, fmt);
  }
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  if (parts.minute === '00' && parts.second === '00') {
    return true;
  }
  // Offset transitions (e.g. Lord Howe 01:59 +11:00 -> 01:30 +10:30)
  // split buckets even though the wall minute is not 00.
  return offsetLabel(ms, timeZone) !== offsetLabel(ms - 60000, timeZone);
}

const wallPartsFormatters = new Map<string, Intl.DateTimeFormat>();
function wallParts(ms: number, timeZone: string): Record<string, string> {
  const cacheKey = `${timeZone}|${ms}`;
  const cached = wallPartsCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  let fmt = wallPartsFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    wallPartsFormatters.set(timeZone, fmt);
  }
  return Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

const wallPartsCache = new Map<string, Record<string, string>>();

function offsetMinutes(label: string): number {
  const [h, m] = label.split(':').map(Number) as [number, number];
  return (label.startsWith('-') ? -1 : 1) * (Math.abs(h) * 60 + m);
}

function wallToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  timeZone: string,
): number {
  const utcWall = Date.UTC(year, month - 1, day, hour);
  const first = offsetLabel(utcWall, timeZone);
  const guess = utcWall - offsetMinutes(first) * 60000;
  // Refine only when the offset at the guess differs (near transitions).
  return offsetLabel(guess, timeZone) === first
    ? guess
    : utcWall - offsetMinutes(offsetLabel(guess, timeZone)) * 60000;
}

/** Boundary check on the wall clock only (minute/second 00); the
 * offset-change branch of isHourBoundary is only needed by scans. */
function isWallHourBoundary(ms: number, timeZone: string): boolean {
  let fmt = hourBoundaryFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    hourBoundaryFormatters.set(timeZone, fmt);
  }
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  return parts.minute === '00' && parts.second === '00';
}

const nextBoundaryCache = new Map<string, number>();
function nextLocalHourBoundary(ms: number, timeZone: string): number {
  const cacheKey = `${timeZone}|${ms}`;
  const cached = nextBoundaryCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const p = wallParts(ms, timeZone);
  const nextHour = Number(p.hour) + 1;
  const candidate = wallToUtcMs(
    Number(p.year),
    Number(p.month),
    Number(p.day) + (nextHour === 24 ? 1 : 0),
    nextHour === 24 ? 0 : nextHour,
    timeZone,
  );
  // A jump over a full hour means a repeated hour (fall-back) lies in
  // between; a non-boundary candidate means a transition gap.
  // Wall-clock candidates always land on minute 00; a non-zero
  // minute/second (transition gap) or a >1h jump falls back to scan.
  if (candidate > ms && candidate - ms <= 3600000 && isWallHourBoundary(candidate, timeZone)) {
    nextBoundaryCache.set(cacheKey, candidate);
    return candidate;
  }
  let scan = Math.floor(ms / 60000) * 60000 + 60000;
  while (!isHourBoundary(scan, timeZone)) {
    scan += 60000;
  }
  nextBoundaryCache.set(cacheKey, scan);
  return scan;
}

export function bucketByHour(tasks: readonly TaskMetrics[], timeZone: string): HourBucket[] {
  const byKey = new Map<string, HourBucket>();
  for (const task of tasks) {
    const w = windowsOf(task);
    if (!w.elapsed) {
      continue;
    }
    // Step on LOCAL hour boundaries (not UTC hours), so half-hour
    // zones split correctly; the key includes the offset, so repeated
    // DST hours land in distinct buckets.
    // Floor to the previous local hour via wall-clock arithmetic
    // (minute scan only when a repeated/gap hour makes it ambiguous).
    const wp = wallParts(w.elapsed[0], timeZone);
    let hourStart = wallToUtcMs(
      Number(wp.year),
      Number(wp.month),
      Number(wp.day),
      Number(wp.hour),
      timeZone,
    );
    if (!(hourStart <= w.elapsed[0] && isWallHourBoundary(hourStart, timeZone))) {
      hourStart = Math.floor(w.elapsed[0] / 60000) * 60000;
      while (!isHourBoundary(hourStart, timeZone)) {
        hourStart -= 60000;
      }
    }
    while (hourStart < w.elapsed[1]) {
      const hourEnd = nextLocalHourBoundary(hourStart + 1, timeZone);
      const wp = wallParts(hourStart, timeZone);
      const parts: LocalParts = {
        date: `${wp.year}-${wp.month}-${wp.day}`,
        hour: Number(wp.hour),
        offset: offsetLabel(hourStart, timeZone),
      };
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
      const clipped = overlapMs(w.elapsed[0], w.elapsed[1], hourStart, hourEnd);
      if (clipped > 0) {
        if (!bucket.runIds.includes(task.runId)) {
          bucket.runIds.push(task.runId);
          bucket.runCount += 1;
        }
        bucket.elapsedMs += clipped;
      }
      for (const [a, b] of w.active) {
        bucket.activeMs += overlapMs(a, b, hourStart, hourEnd);
      }
      hourStart = hourEnd;
    }
  }
  return [...byKey.values()].sort((a, b) =>
    a.date === b.date
      ? a.hour - b.hour // insertion order keeps fall-back offsets chronological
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

export function workTime(
  runs: readonly ProjectedRunInput[],
  _now: string,
  window?: { from?: string; to?: string },
): WorkTimeSummary {
  const lo = window?.from !== undefined ? Date.parse(window.from) : -Infinity;
  const hi = window?.to !== undefined ? Date.parse(window.to) : Infinity;
  let aggregateWorkerMs = 0;
  let invocationCount = 0;
  let unknownDurationCount = 0;
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations)) {
      invocationCount += 1;
      const start = inv.startedAt ? Date.parse(inv.startedAt) : NaN;
      const end = inv.endedAt ? Date.parse(inv.endedAt) : NaN;
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        const a = Math.max(start, lo);
        const b = Math.min(end, hi);
        if (b > a) {
          aggregateWorkerMs += b - a;
        }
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
  /** Present ONLY when at least one distinct invocation recorded cache tokens.
   * Read/write coverage is preserved separately: a direction with no
   * evidence has total null (UNKNOWN), never zero-as-fact. */
  cache: { read: TokenFieldTotals; write: TokenFieldTotals } | null;
}

export type DimensionsWindow = { from?: string; to?: string };

/** Same half-open receipt rule as projection.ts: a receipt with a
 * recordedAt outside the window is excluded; receipts without one are kept. */
function receiptInWindow(inv: ProjectedInvocation, window?: DimensionsWindow): boolean {
  if (!window || (window.from === undefined && window.to === undefined)) {
    return true;
  }
  const recordedAt = inv.usage.recordedAt;
  if (recordedAt === undefined) {
    return true;
  }
  const ms = Date.parse(recordedAt);
  if (window.from !== undefined && ms < Date.parse(window.from)) {
    return false;
  }
  if (window.to !== undefined && ms >= Date.parse(window.to)) {
    return false;
  }
  return true;
}

export function tokensByModel(
  runs: readonly ProjectedRunInput[],
  window?: DimensionsWindow,
): ModelTokens[] {
  const byModel = new Map<string, ProjectedInvocation[]>();
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations).filter((i) =>
      receiptInWindow(i, window),
    )) {
      const model = inv.model ?? 'unknown';
      const list = byModel.get(model) ?? [];
      list.push(inv);
      byModel.set(model, list);
    }
  }
  return [...byModel.entries()]
    .map(([model, invocations]) => {
      const hasCacheEvidence = invocations.some(
        (i) => validToken(i.usage.cacheReadTokens) || validToken(i.usage.cacheWriteTokens),
      );
      const cache = hasCacheEvidence
        ? {
            read: field(invocations.map((i) => i.usage.cacheReadTokens)),
            write: field(invocations.map((i) => i.usage.cacheWriteTokens)),
          }
        : null;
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
  window?: DimensionsWindow,
): DimensionGroup[] {
  const byKey = new Map<string, { invocations: ProjectedInvocation[]; runIds: Set<string> }>();
  for (const run of runs) {
    for (const inv of distinctInvocations(run.invocations).filter((i) =>
      receiptInWindow(i, window),
    )) {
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
  window?: { from?: string; to?: string },
): Dimensions {
  const wt = workTime(runs, now, window);
  return {
    timeZone,
    days: bucketByDay(tasks, timeZone),
    hours: bucketByHour(tasks, timeZone),
    byAgent: groupBy(runs, (inv) => inv.agent, window),
    byService: groupBy(runs, (inv) => inv.service, window),
    byModel: tokensByModel(runs, window),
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
