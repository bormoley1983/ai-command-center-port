/**
 * F5-4 slice 8 — the metrics dashboard (spec M0-10: "The UI identifies
 * PARTIAL and UNKNOWN values rather than presenting zero as fact").
 *
 * Rendering contract:
 * - A null aggregate (cost total, token total) renders UNKNOWN — never
 *   a numeric zero standing in for an absent aggregate — together with
 *   its known/unknown counts.
 * - A run/scope whose durations are PARTIAL (open or interrupted) carries
 *   a PARTIAL badge; the counts never imply completeness.
 * - A missing text evidence (resolution, reason, opened time, issue id)
 *   renders UNKNOWN — never an invented value.
 * - The flow-issues section shows the slice-6 view rows (run, type,
 *   opened time, status, resolution) from the durable events.
 *
 * Read-only: two session-guarded GETs on mount; no polling, no
 * mutations. Loading/error/empty states are explicit (never a blank
 * that could read as "zero runs").
 */
import { useEffect, useState, type JSX } from 'react';
import {
  fetchFlowIssues,
  fetchMetricsProjection,
  type CostAggregation,
  type FlowIssueFilters,
  type FlowIssueRow,
  type MetricsProjection,
  type ProjectionFilters,
  type TimeView,
  type TokenTotals,
} from './metrics-api.js';

/** UNKNOWN is the ONLY honest rendering of a null aggregate. */
const UNKNOWN = 'UNKNOWN';

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return UNKNOWN;
  }
  if (ms === 0) {
    return '0s'; // a MEASURED zero stays a zero
  }
  if (ms < 1000) {
    return '<1s'; // positive subsecond activity is never a displayed zero
  }
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function TimeCell({ time }: { time: TimeView }): JSX.Element {
  return (
    <span data-testid="metrics-time">
      elapsed {formatMs(time.elapsedMs)} / active {formatMs(time.activeMs)}
      {time.partial && (
        <strong
          data-testid="metrics-partial"
          title="duration is not complete fact (open or interrupted)"
        >
          {' '}
          PARTIAL
        </strong>
      )}
    </span>
  );
}

function CostCell({ costs }: { costs: CostAggregation }): JSX.Element {
  if (costs.currencies.length === 0) {
    return (
      <span data-testid="metrics-costs">
        {costs.unknownCount > 0 ? (
          <span data-testid="metrics-unknown">
            {UNKNOWN} ({costs.knownCount} known / {costs.unknownCount} unknown)
          </span>
        ) : (
          'no cost records'
        )}
      </span>
    );
  }
  return (
    <span data-testid="metrics-costs">
      {costs.currencies.map((bucket) => (
        <span key={bucket.currency} data-testid="metrics-cost-bucket">
          {bucket.currency}: {bucket.total ?? <span data-testid="metrics-unknown">{UNKNOWN}</span>}{' '}
          ({bucket.knownCount} known / {bucket.unknownCount} unknown){' '}
        </span>
      ))}
      {costs.unknownCount > 0 && (
        <span data-testid="metrics-unknown">+{costs.unknownCount} unknown overall</span>
      )}
    </span>
  );
}

function TokenField({
  label,
  field,
}: {
  label: string;
  field: TokenTotals[keyof TokenTotals];
}): JSX.Element {
  return (
    <span data-testid="metrics-token-field">
      {label}: {field.total ?? <span data-testid="metrics-unknown">{UNKNOWN}</span>} (
      {field.knownCount} known / {field.unknownCount} unknown)
    </span>
  );
}

function TokenCell({ tokens }: { tokens: TokenTotals }): JSX.Element {
  return (
    <span data-testid="metrics-tokens">
      <TokenField label="prompt" field={tokens.prompt} />{' '}
      <TokenField label="completion" field={tokens.completion} />{' '}
      <TokenField label="total" field={tokens.total} />
    </span>
  );
}

function CountsCell({
  counts,
}: {
  counts: MetricsProjection['tasks'][number]['counts'];
}): JSX.Element {
  return (
    <span data-testid="metrics-counts">
      reviews {counts.reviewCycles} / handoffs {counts.workerHandoffs} / retries {counts.retries}
    </span>
  );
}

function FlowIssueCell({ issue }: { issue: FlowIssueRow }): JSX.Element {
  return (
    <tr role="row" data-testid="metrics-flow-issue" data-runid={issue.runId}>
      <td role="cell">
        <span className="metrics-cell-label" aria-hidden="true" data-label="run" />
        {issue.runId}
      </td>
      <td role="cell" data-testid="metrics-issue-type">
        <span className="metrics-cell-label" aria-hidden="true" data-label="type" />
        {issue.type}
      </td>
      <td role="cell">
        <span className="metrics-cell-label" aria-hidden="true" data-label="opened" />
        {issue.openedAt ?? UNKNOWN}
      </td>
      <td role="cell" data-testid="metrics-issue-status">
        <span className="metrics-cell-label" aria-hidden="true" data-label="status" />
        {issue.status === 'open' ? 'OPEN' : 'RESOLVED'}
        {issue.status === 'open' && <strong data-testid="metrics-issue-open"> OPEN</strong>}
      </td>
      <td role="cell" data-testid="metrics-issue-resolution">
        <span className="metrics-cell-label" aria-hidden="true" data-label="resolution" />
        {issue.status === 'resolved' ? (issue.resolution ?? UNKNOWN) : '—'}
      </td>
    </tr>
  );
}

/** The M0-10 filter query (the server's strict contract). */
interface FilterState {
  projectId: string;
  from: string;
  to: string;
  model: string;
  outcome: string;
}

const EMPTY_FILTERS: FilterState = { projectId: '', from: '', to: '', model: '', outcome: '' };

function definedFilters(filters: FilterState): {
  projection: ProjectionFilters;
  flow: FlowIssueFilters;
} {
  // The flow-issue endpoint supports project + time only (the server's
  // strict contract refuses model/outcome there).
  const projection: ProjectionFilters = {};
  const flow: FlowIssueFilters = {};
  if (filters.projectId !== '') {
    projection.projectId = filters.projectId;
    flow.projectId = filters.projectId;
  }
  if (filters.from !== '') {
    projection.from = filters.from;
    flow.from = filters.from;
  }
  if (filters.to !== '') {
    projection.to = filters.to;
    flow.to = filters.to;
  }
  if (filters.model !== '') {
    projection.model = filters.model;
  }
  if (filters.outcome !== '') {
    projection.outcome = filters.outcome;
  }
  return { projection, flow };
}

export function MetricsDashboard(): JSX.Element {
  const [projection, setProjection] = useState<MetricsProjection | null>(null);
  const [issues, setIssues] = useState<FlowIssueRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<FilterState>(EMPTY_FILTERS);
  // Round-3 P3: the results are tied to the query that produced them —
  // `loading` is set SYNCHRONOUSLY with every query change (the handler
  // below), so the previous response (and its empty-state labels) never
  // renders against a different, still-pending query.
  const [loading, setLoading] = useState(true);
  // A nonce that guarantees the effect re-runs even when `applied` keeps
  // its object reference (the retry-the-same-rejected-query path).
  const [nonce, setNonce] = useState(0);

  const applyQuery = (next: FilterState): void => {
    // Round-4 P2: a no-op query change must NOT set loading — React
    // bails out when `applied` is unchanged (same values), the effect
    // never re-runs, and the dashboard would load forever. A repeated
    // query WITH an outstanding error still retries (the fresh object
    // reference re-runs the effect).
    const sameQuery =
      next.projectId === applied.projectId &&
      next.from === applied.from &&
      next.to === applied.to &&
      next.model === applied.model &&
      next.outcome === applied.outcome;
    if (sameQuery && error === null) {
      return; // the displayed results already correspond to this query
    }
    setApplied(next);
    setLoading(true);
    setNonce((n) => n + 1);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const { projection: projQuery, flow: flowQuery } = definedFilters(applied);
    const load = async (): Promise<void> => {
      try {
        const [proj, flow] = await Promise.all([
          fetchMetricsProjection(projQuery),
          fetchFlowIssues(flowQuery),
        ]);
        if (!cancelled) {
          setProjection(proj);
          setIssues(flow.issues);
          setError(null);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'metrics request failed');
          setLoading(false);
        }
      }
    };
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [applied, nonce]);

  const anyFilterApplied =
    applied.projectId !== '' ||
    applied.from !== '' ||
    applied.to !== '' ||
    applied.model !== '' ||
    applied.outcome !== '';

  const filterForm = (
    <form
      className="metrics-filters"
      data-testid="metrics-filters"
      onSubmit={(event) => {
        event.preventDefault();
        applyQuery(filters);
      }}
    >
      <label>
        project{' '}
        <input
          data-testid="metrics-filter-project"
          value={filters.projectId}
          onChange={(e) => setFilters({ ...filters, projectId: e.target.value })}
        />
      </label>{' '}
      <label>
        from{' '}
        <input
          data-testid="metrics-filter-from"
          value={filters.from}
          onChange={(e) => setFilters({ ...filters, from: e.target.value })}
        />
      </label>{' '}
      <label>
        to{' '}
        <input
          data-testid="metrics-filter-to"
          value={filters.to}
          onChange={(e) => setFilters({ ...filters, to: e.target.value })}
        />
      </label>{' '}
      <label>
        model{' '}
        <input
          data-testid="metrics-filter-model"
          value={filters.model}
          onChange={(e) => setFilters({ ...filters, model: e.target.value })}
        />
      </label>{' '}
      <label>
        outcome{' '}
        <input
          data-testid="metrics-filter-outcome"
          value={filters.outcome}
          onChange={(e) => setFilters({ ...filters, outcome: e.target.value })}
        />
      </label>{' '}
      <button type="submit" data-testid="metrics-filters-apply">
        Apply
      </button>{' '}
      <button
        type="button"
        data-testid="metrics-filters-clear"
        onClick={() => {
          setFilters(EMPTY_FILTERS);
          applyQuery(EMPTY_FILTERS);
        }}
      >
        Clear
      </button>
    </form>
  );

  if (error !== null) {
    // Round-2 P2: the filter form STAYS available when a request was
    // rejected (e.g. an invalid from/to bound) — the user can correct
    // or clear the query without leaving and reopening the view.
    return (
      <section className="metrics-dashboard" data-testid="metrics-dashboard">
        <h2>Metrics</h2>
        {filterForm}
        <p role="alert" data-testid="metrics-error">
          Metrics unavailable: {error}
        </p>
      </section>
    );
  }
  if (loading || projection === null || issues === null) {
    return (
      <section className="metrics-dashboard" data-testid="metrics-dashboard">
        <h2>Metrics</h2>
        {filterForm}
        <p role="status" data-testid="metrics-loading">
          Loading metrics…
        </p>
      </section>
    );
  }

  const { tasks, projects, global } = projection;
  const empty = tasks.length === 0 && projects.length === 0 && global.runCount === 0;

  return (
    <section className="metrics-dashboard" data-testid="metrics-dashboard">
      <h2>Metrics</h2>
      {filterForm}
      {empty && anyFilterApplied && (
        <p role="status" data-testid="metrics-filtered-empty">
          No runs match the current filters — this is an empty RESULT, not an empty workspace.
        </p>
      )}
      {empty && !anyFilterApplied && (
        <p role="status" data-testid="metrics-empty">
          No runs recorded yet — metrics appear once runs exist. (No value here is zero-as-fact;
          absent evidence reads UNKNOWN.)
        </p>
      )}

      <h3 data-testid="metrics-global-heading">Global</h3>
      <div className="metrics-summary" data-testid="metrics-global">
        <p>
          runs {global.runCount} / partial{' '}
          {global.partialRunCount > 0 ? (
            <strong data-testid="metrics-partial">{global.partialRunCount} PARTIAL</strong>
          ) : (
            global.partialRunCount
          )}{' '}
          / elapsed {formatMs(global.elapsedMs)} / active {formatMs(global.activeMs)}
        </p>
        <p>
          <CountsCell counts={global.counts} />
        </p>
        <p>
          costs: <CostCell costs={global.costs} />
        </p>
        <p>
          tokens: <TokenCell tokens={global.tokens} />
        </p>
      </div>

      <h3 data-testid="metrics-projects-heading">Projects</h3>
      <div className="table-scroll" role="region" aria-label="Project metrics" tabIndex={0}>
        <table role="table" data-testid="metrics-projects">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">project</th>
              <th role="columnheader">runs</th>
              <th role="columnheader">time</th>
              <th role="columnheader">counts</th>
              <th role="columnheader">costs</th>
              <th role="columnheader">tokens</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {projects.map((project) => (
              <tr role="row" key={project.projectId} data-testid="metrics-project-row">
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="project" />
                  {project.projectId ?? UNKNOWN}
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="runs" />
                  {project.runCount}
                  {project.partialRunCount > 0 && (
                    <span data-testid="metrics-partial"> ({project.partialRunCount} PARTIAL)</span>
                  )}
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="time" />
                  <TimeCell
                    time={{
                      elapsedMs: project.elapsedMs,
                      activeMs: project.activeMs,
                      partial: project.partialRunCount > 0,
                    }}
                  />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="counts" />
                  <CountsCell counts={project.counts} />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="costs" />
                  <CostCell costs={project.costs} />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="tokens" />
                  <TokenCell tokens={project.tokens} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 data-testid="metrics-tasks-heading">Tasks (runs)</h3>
      <div className="table-scroll" role="region" aria-label="Run metrics" tabIndex={0}>
        <table role="table" data-testid="metrics-tasks">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">run</th>
              <th role="columnheader">project</th>
              <th role="columnheader">time</th>
              <th role="columnheader">counts</th>
              <th role="columnheader">costs</th>
              <th role="columnheader">tokens</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {tasks.map((task) => (
              <tr
                role="row"
                key={task.runId}
                data-testid="metrics-task-row"
                data-runid={task.runId}
              >
                <td role="cell" data-testid="metrics-task-runid">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="run" />
                  {task.runId}
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="project" />
                  {task.projectId}
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="time" />
                  <TimeCell time={task.time} />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="counts" />
                  <CountsCell counts={task.counts} />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="costs" />
                  <CostCell costs={task.costs} />
                </td>
                <td role="cell">
                  <span className="metrics-cell-label" aria-hidden="true" data-label="tokens" />
                  <TokenCell tokens={task.tokens} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 data-testid="metrics-flow-issues-heading">Flow issues</h3>
      <div className="table-scroll" role="region" aria-label="Flow issues" tabIndex={0}>
        <table role="table" data-testid="metrics-flow-issues">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">run</th>
              <th role="columnheader">type</th>
              <th role="columnheader">opened</th>
              <th role="columnheader">status</th>
              <th role="columnheader">resolution</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {issues.length === 0 && (
              <tr role="row" data-testid="metrics-flow-issues-empty">
                <td role="cell" colSpan={5}>
                  No flow issues recorded.
                </td>
              </tr>
            )}
            {issues.map((issue, index) => (
              <FlowIssueCell key={`${issue.runId}-${issue.issueId ?? index}`} issue={issue} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
