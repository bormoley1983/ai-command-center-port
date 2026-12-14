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
  type FlowIssueRow,
  type MetricsProjection,
  type TimeView,
  type TokenTotals,
} from './metrics-api.js';

/** UNKNOWN is the ONLY honest rendering of a null aggregate. */
const UNKNOWN = 'UNKNOWN';

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return UNKNOWN;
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
    <tr data-testid="metrics-flow-issue" data-runid={issue.runId}>
      <td>{issue.runId}</td>
      <td data-testid="metrics-issue-type">{issue.type}</td>
      <td>{issue.openedAt ?? UNKNOWN}</td>
      <td data-testid="metrics-issue-status">
        {issue.status === 'open' ? 'OPEN' : 'RESOLVED'}
        {issue.status === 'open' && <strong data-testid="metrics-issue-open"> OPEN</strong>}
      </td>
      <td data-testid="metrics-issue-resolution">
        {issue.status === 'resolved' ? (issue.resolution ?? UNKNOWN) : '—'}
      </td>
    </tr>
  );
}

export function MetricsDashboard(): JSX.Element {
  const [projection, setProjection] = useState<MetricsProjection | null>(null);
  const [issues, setIssues] = useState<FlowIssueRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const [proj, flow] = await Promise.all([fetchMetricsProjection(), fetchFlowIssues()]);
        if (!cancelled) {
          setProjection(proj);
          setIssues(flow.issues);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'metrics request failed');
        }
      }
    };
    void load();
    return (): void => {
      cancelled = true;
    };
  }, []);

  if (error !== null) {
    return (
      <section data-testid="metrics-dashboard">
        <h2>Metrics</h2>
        <p role="alert" data-testid="metrics-error">
          Metrics unavailable: {error}
        </p>
      </section>
    );
  }
  if (projection === null || issues === null) {
    return (
      <section data-testid="metrics-dashboard">
        <h2>Metrics</h2>
        <p data-testid="metrics-loading">Loading metrics…</p>
      </section>
    );
  }

  const { tasks, projects, global } = projection;
  const empty = tasks.length === 0 && projects.length === 0 && global.runCount === 0;

  return (
    <section data-testid="metrics-dashboard">
      <h2>Metrics</h2>
      {empty && (
        <p data-testid="metrics-empty">
          No runs recorded yet — metrics appear once runs exist. (No value here is zero-as-fact;
          absent evidence reads UNKNOWN.)
        </p>
      )}

      <h3 data-testid="metrics-global-heading">Global</h3>
      <div data-testid="metrics-global">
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
      <table data-testid="metrics-projects">
        <thead>
          <tr>
            <th>project</th>
            <th>runs</th>
            <th>time</th>
            <th>counts</th>
            <th>costs</th>
            <th>tokens</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((project) => (
            <tr key={project.projectId} data-testid="metrics-project-row">
              <td>{project.projectId ?? UNKNOWN}</td>
              <td>
                {project.runCount}
                {project.partialRunCount > 0 && (
                  <span data-testid="metrics-partial"> ({project.partialRunCount} PARTIAL)</span>
                )}
              </td>
              <td>
                <TimeCell
                  time={{
                    elapsedMs: project.elapsedMs,
                    activeMs: project.activeMs,
                    partial: project.partialRunCount > 0,
                  }}
                />
              </td>
              <td>
                <CountsCell counts={project.counts} />
              </td>
              <td>
                <CostCell costs={project.costs} />
              </td>
              <td>
                <TokenCell tokens={project.tokens} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 data-testid="metrics-tasks-heading">Tasks (runs)</h3>
      <table data-testid="metrics-tasks">
        <thead>
          <tr>
            <th>run</th>
            <th>project</th>
            <th>time</th>
            <th>counts</th>
            <th>costs</th>
            <th>tokens</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <tr key={task.runId} data-testid="metrics-task-row" data-runid={task.runId}>
              <td data-testid="metrics-task-runid">{task.runId}</td>
              <td>{task.projectId}</td>
              <td>
                <TimeCell time={task.time} />
              </td>
              <td>
                <CountsCell counts={task.counts} />
              </td>
              <td>
                <CostCell costs={task.costs} />
              </td>
              <td>
                <TokenCell tokens={task.tokens} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 data-testid="metrics-flow-issues-heading">Flow issues</h3>
      <table data-testid="metrics-flow-issues">
        <thead>
          <tr>
            <th>run</th>
            <th>type</th>
            <th>opened</th>
            <th>status</th>
            <th>resolution</th>
          </tr>
        </thead>
        <tbody>
          {issues.length === 0 && (
            <tr data-testid="metrics-flow-issues-empty">
              <td colSpan={5}>No flow issues recorded.</td>
            </tr>
          )}
          {issues.map((issue, index) => (
            <FlowIssueCell key={`${issue.runId}-${issue.issueId ?? index}`} issue={issue} />
          ))}
        </tbody>
      </table>
    </section>
  );
}
