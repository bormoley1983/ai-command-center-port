/**
 * F5-4 metrics — projection assembly (plan F5-4 slice 5: task / project /
 * cross-project views).
 *
 * Assembles the slices 2-4 primitives into the three view levels from
 * durable state/events:
 * - time: {@link computeRunTimeMetrics} over {@link derivePhaseIntervals}
 *   (ADR 0009 — elapsed/active/partial);
 * - counts: {@link countDeduplicatedEvents} (dedup by `event_id` — a
 *   replay never inflates a count);
 * - costs: {@link aggregateCosts} (per-currency sums with known/unknown
 *   counts; unknowns are never zero-as-fact).
 *
 * Pure computation over the input records; reading durable state into
 * these shapes is the caller's job (the API/routes layer, slice 7), not
 * this module's. The projection is RE-DERIVED on every call from the same
 * input — nothing is cached or accumulated — so re-deriving after a
 * restart from the same durable rows yields deep-equal results (the
 * acceptance criterion "totals reconcile ... after restart").
 *
 * Level reconciliation (the acceptance criterion "totals reconcile at all
 * levels"):
 * - a task (run) view is computed from that run's records;
 * - a project view sums its runs' task views (and re-deduplicates the
 *   project's events, so a cross-run replay still cannot inflate);
 * - the global view sums the project views the same way.
 * Time sums are exact integer-ms sums of the same task values; counts and
 * per-currency costs reconcile by construction (dedup is idempotent and
 * the currency sums use exactly-representable accumulation over the same
 * records).
 */
import {
  computeRunTimeMetrics,
  derivePhaseIntervals,
  type RunTimeMetrics,
  type StateTransition,
} from './intervals.js';
import {
  countDeduplicatedEvents,
  deduplicateByEventId,
  type CountableEvent,
  type DeduplicatedEventCounts,
} from './event-counts.js';
import { aggregateCosts, type CostAggregation, type CostRecord } from './costs.js';

/** One projected reviewer invocation (the durable invocation + its usage). */
export interface ProjectedInvocation {
  /** The invocation's durable identity (a replayed invocation repeats it). */
  invocationId: string;
  /** The usage record for the invocation (`missing` usage included). */
  usage: CostRecord;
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
}

/** The task (run) level view. */
export interface TaskMetrics {
  runId: string;
  projectId: string;
  time: RunTimeMetrics;
  counts: DeduplicatedEventCounts;
  costs: CostAggregation;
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
 * Deduplicate invocations by `invocation_id` — the FIRST occurrence of
 * each id wins (the same replay rule as the event stream), so a duplicated
 * invocation row can never double-count a cost.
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

function costRecords(invocations: readonly ProjectedInvocation[]): CostRecord[] {
  return deduplicateInvocations(invocations).map((invocation) => invocation.usage);
}

function projectTask(run: ProjectedRunInput, now: string): TaskMetrics {
  const intervals = derivePhaseIntervals(run.transitions, run.createdAt);
  return {
    runId: run.runId,
    projectId: run.projectId,
    time: computeRunTimeMetrics(intervals, run.createdAt, now),
    counts: countDeduplicatedEvents(run.events),
    costs: aggregateCosts(costRecords(run.invocations)),
  };
}

function sumScope(
  projectId: string | undefined,
  tasks: readonly TaskMetrics[],
  events: readonly CountableEvent[],
  invocations: readonly ProjectedInvocation[],
): ScopeMetrics {
  const counts = countDeduplicatedEvents(deduplicateByEventId(events));
  return {
    ...(projectId !== undefined ? { projectId } : {}),
    runCount: tasks.length,
    elapsedMs: tasks.reduce((sum, task) => sum + task.time.elapsedMs, 0),
    activeMs: tasks.reduce((sum, task) => sum + task.time.activeMs, 0),
    partialRunCount: tasks.filter((task) => task.time.partial).length,
    counts,
    costs: aggregateCosts(costRecords(invocations)),
  };
}

/**
 * Build the task / project / global metrics projection from the durable
 * run inputs. `now` bounds open intervals (an ongoing run's elapsed/active
 * time extends to it). Deterministic: tasks sorted by runId, projects by
 * projectId, and every level re-derived from the input records.
 */
export function projectMetrics(runs: readonly ProjectedRunInput[], now: string): MetricsProjection {
  const tasks = runs
    .map((run) => projectTask(run, now))
    .sort((a, b) => (a.runId < b.runId ? -1 : 1));

  const byProject = new Map<string, ProjectedRunInput[]>();
  for (const run of runs) {
    const group = byProject.get(run.projectId);
    if (group === undefined) {
      byProject.set(run.projectId, [run]);
    } else {
      group.push(run);
    }
  }
  const projects: ScopeMetrics[] = [];
  for (const projectId of [...byProject.keys()].sort()) {
    const group = byProject.get(projectId)!;
    const groupTasks = tasks.filter((task) => task.projectId === projectId);
    projects.push(
      sumScope(
        projectId,
        groupTasks,
        group.flatMap((run) => run.events),
        group.flatMap((run) => run.invocations),
      ),
    );
  }

  const global = sumScope(
    undefined,
    tasks,
    runs.flatMap((run) => run.events),
    runs.flatMap((run) => run.invocations),
  );

  return { tasks, projects, global };
}
