/**
 * F5-4 metrics API routes (plan F5-4 slice 7, spec M0-10: "Add project,
 * time, model and outcome filters, and a flow-issues report ... with
 * session guard, CSRF and idempotency where mutating; read-only GETs
 * otherwise").
 *
 *   GET /api/v1/metrics/projection   — the task/project/global metrics
 *                                      projection (slice 5) over the
 *                                      durable state, with the
 *                                      project/time/model/outcome
 *                                      filters (slice 7).
 *   GET /api/v1/metrics/flow-issues  — the flow-issues view (slice 6)
 *                                      over the durable
 *                                      flow_issue events, with the
 *                                      project/time filters.
 *
 * SECURITY POSTURE (read-only surface):
 * - Session guard on EVERY route (the F1 boundary — no anonymous reads
 *   of operational metrics).
 * - CSRF protection and idempotency keys guard MUTATING routes; this
 *   surface has NONE (the views derive from durable state and change
 *   nothing — GET is safe by HTTP semantics), so no mutation
 *   machinery is added. A future mutating metrics route must add
 *   CSRF + an idempotency key (F0 contract).
 * - Query parameters are STRICT: unknown parameters, array values,
 *   empty values and unparseable date bounds are refused with the
 *   typed 400 {@link MetricsFilterError} (the F0 error contract maps
 *   it — no silent degradation).
 *
 * The projection is RE-DERIVED per request from the durable store
 * (nothing cached), so the API reconciles with the pure modules at
 * every call.
 */
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { readFlowIssueSnapshot, readMetricsInputs } from '../metrics/adapter.js';
import { projectMetrics } from '../metrics/projection.js';
import { buildDimensions } from '../metrics/dimensions.js';
import { buildFlowIssueView } from '../metrics/flow-issues.js';
import {
  applyMetricsFilters,
  filterFlowIssueRows,
  parseFlowIssueFilters,
  parseMetricsFilters,
  taskOverlapsWindow,
} from '../metrics/filters.js';

export interface MetricsRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  /** Injectable clock (tests); defaults to the real time. */
  now?: () => Date;
}

export async function metricsRoutes(
  server: FastifyInstance,
  options: MetricsRoutesOptions,
): Promise<void> {
  const guard = requireSession(options.db, options.sessionDeps);
  const nowIso = (): string => (options.now?.() ?? new Date()).toISOString();

  server.get('/api/v1/metrics/projection', { preHandler: guard }, async (request) => {
    const filters = parseMetricsFilters(request.query);
    // Window selection happens on projected INTERVALS (a run crossing
    // midnight is selected by both adjacent days), not on creation time.
    const { from, to, ...rest } = filters;
    const inputs = applyMetricsFilters(readMetricsInputs(options.db), rest);
    const first = projectMetrics(inputs, nowIso());
    const selectedTasks =
      from === undefined && to === undefined
        ? first.tasks
        : first.tasks.filter((task) => taskOverlapsWindow(task, from, to));
    const selectedIds = new Set(selectedTasks.map((task) => task.runId));
    const selectedInputs = inputs.filter((input) => selectedIds.has(input.runId));
    // Re-project the selected subset WITH the window so elapsed/active
    // clip and receipts attribute once by recordedAt.
    const window = from === undefined && to === undefined ? undefined : { from, to };
    const projection = projectMetrics(selectedInputs, nowIso(), window);
    return {
      ...projection,
      dimensions: buildDimensions(
        selectedInputs,
        projection.tasks,
        filters.timeZone ?? 'UTC',
        nowIso(),
        window,
      ),
    };
  });

  server.get('/api/v1/metrics/flow-issues', { preHandler: guard }, async (request) => {
    const filters = parseFlowIssueFilters(request.query);
    // One consistent snapshot for the events AND their run attribution.
    const { events, runProject } = readFlowIssueSnapshot(options.db);
    const rows = buildFlowIssueView(events, nowIso());
    return { issues: filterFlowIssueRows(rows, filters, runProject) };
  });
}
