/**
 * Baseline migration (version 1) + the migration registry.
 *
 * F0 established the migration mechanism and application metadata. F1 adds
 * the auth tables (accounts, credentials, sessions) as version 2; F2 adds
 * the workspace registration table (projects) as version 3, with the board
 * state (cards, attempts, events, idempotency ledger) arriving as version
 * 4; F3 adds the provider settings singleton as version 5. `allMigrations`
 * is the single registry every runtime path uses (server startup, host
 * commands, backup interchange, tests) — new milestones append here, never
 * edit an applied version.
 */
import type { Migration } from './migrations.js';
import { authMigration } from './migrations-auth.js';
import { boardProjectsMigration, boardStateMigration } from './migrations-board.js';
import { commandApprovalGrantedDecisionMigration } from './migrations-command-approval-granted-decision.js';
import { commandApprovalRevisionMigration } from './migrations-command-approval-revision.js';
import { commandApprovalsMigration } from './migrations-command-approvals.js';
import { cycleControlsMigration } from './migrations-cycle-controls.js';
import { grantBindingMigration } from './migrations-grant-binding.js';
import { grantClaimsMigration } from './migrations-grant-claims.js';
import { providerSettingsMigration } from './migrations-provider.js';
import { proposalsMigration } from './migrations-proposals.js';
import { reservationOwnerMigration } from './migrations-reservation-owner.js';
import { reviewerInvocationsMigration } from './migrations-reviewer-invocations.js';
import { reviewerCancellationMigration } from './migrations-reviewer-cancellation.js';
import { reviewerUncertainMigration } from './migrations-reviewer-uncertain.js';
import { retryScheduleMigration } from './migrations-retry-schedule.js';
import { retryScheduleLocalOnlyMigration } from './migrations-retry-schedule-local-only.js';
import { retryScheduleWindowStartMigration } from './migrations-retry-schedule-window-start.js';
import { retryScheduleInvocationLinkMigration } from './migrations-retry-schedule-invocation-link.js';
import { retryScheduleOwnerPidMigration } from './migrations-retry-schedule-owner-pid.js';
import { invocationUsageMigration } from './migrations-invocation-usage.js';
import { projectRetentionMigration } from './migrations-project-retention.js';
import { retentionCleanupIntentsMigration } from './migrations-retention-cleanup-intents.js';
import { retentionContentClaimsMigration } from './migrations-retention-content-claims.js';
import { workerHandoffsMigration } from './migrations-worker-handoffs.js';
import { workerHandoffRemediationMigration } from './migrations-worker-handoff-remediation.js';
import { providerRetryConfigMigration } from './migrations-retry-config.js';
import { f6ApplyIdentityMigration } from './migrations-f6-apply-identity.js';
import { f6ResolutionsMigration } from './migrations-f6-resolutions.js';
import { integrationMigration } from './migrations-integration.js';
import { integrationMigration53 } from './migrations-integration-53.js';
import { integrationMigration54 } from './migrations-integration-54.js';
import { integrationMigration55 } from './migrations-integration-55.js';
import { integrationMigration56 } from './migrations-integration-56.js';
import { integrationMigration57 } from './migrations-integration-57.js';
import { integrationMigration58 } from './migrations-integration-58.js';
import { integrationMigration59 } from './migrations-integration-59.js';
import { integrationMigration60 } from './migrations-integration-60.js';
import { integrationMigration61 } from './migrations-integration-61.js';
import { integrationMigration62 } from './migrations-integration-62.js';
import { integrationMigration63 } from './migrations-integration-63.js';
import { integrationMigration64 } from './migrations-integration-64.js';
import { integrationMigration65 } from './migrations-integration-65.js';
import { integrationMigration66 } from './migrations-integration-66.js';
import { integrationMigration67 } from './migrations-integration-67.js';
import { integrationMigration68 } from './migrations-integration-68.js';
import { integrationMigration69 } from './migrations-integration-69.js';
import { startModeMigration } from './migrations-start-mode.js';
import { startModeOwnershipMigration } from './migrations-start-mode-ownership.js';
import { executionReleasesMigration } from './migrations-execution-releases.js';
import { workerStepReservationsMigration } from './migrations-worker-step-reservations.js';
import { approvalResumeKeyMigration } from './migrations-approval-resume-key.js';
import { workerStepRootIdentityMigration } from './migrations-worker-step-root-identity.js';
import { operationsAccountingMigration } from './migrations-operations-accounting.js';
import { conversationMigration } from './migrations-conversation.js';
import { queuedMessagesMigration } from './migrations-queued-messages.js';
import { accessPoliciesMigration } from './migrations-access-policies.js';
import { accessExpansionEventsMigration } from './migrations-access-expansion-events.js';
import { accessRevisionsMigration } from './migrations-access-revisions.js';
import { workerStepClaimMigration } from './migrations-worker-step-claim.js';
import {
  teamExecutionMigration,
  teamExecutionRepairMigration,
  teamExecutionUpgrade2Migration,
  teamExecutionUpgrade3Migration,
  teamExecutionUpgradeMigration,
} from './migrations-team-execution.js';
import { f6ApplyMigration } from './migrations-f6-apply.js';
import { f6IntentMigration } from './migrations-f6-intent.js';
import { reviewDispatchRecoveryMigration } from './migrations-review-dispatch-recovery.js';
import { reviewDispatchBridgeIntentMigration } from './migrations-review-dispatch-bridge-intent.js';
import { reviewCompletionSnapshotMigration } from './migrations-review-completion-snapshot.js';
import { runsMigration } from './migrations-runs.js';
import { workspaceMigration } from './migrations-workspace.js';
import { attachmentsMigration } from './migrations-attachments.js';
import { preferencesMigration } from './migrations-preferences.js';
import { agentCatalogueMigration } from './migrations-agent-catalogue.js';
import { agentCatalogueAutoincrementMigration } from './migrations-agent-catalogue-autoincrement.js';
import { agentsTeamsMigration } from './migrations-agents-teams.js';
import { retentionSurfacesMigration } from './migrations-retention-surfaces.js';
import {
  capacityElapsedMigration,
  capacityElapsedTimelineMigration,
  capacityElapsedCoordinateRepairMigration,
  capacityElapsedClockStampMigration,
  capacityElapsedEndRepairCorrectionMigration,
  capacityElapsedOpenOnlyRebaseMigration,
  capacitySegmentBaseMigration,
  capacityClockUnverifiedGapMigration,
  capacityUnverifiedGapClaimsMigration,
  capacityUnverifiedGapEpisodesMigration,
  capacityPendingBoundaryMigration,
  capacityPendingKindMigration,
  capacityElapsedOpenRebaseMigration,
  capacityElapsedSegmentNormalizeMigration,
  capacityMigration,
  capacitySegmentsMigration,
} from './migrations-capacity.js';
import { archiveMigration } from './migrations-archive.js';
import {
  drainReleaseMigration,
  drainRestartProofMigration,
  lifecycleMigration,
} from './migrations-lifecycle.js';

export const baselineMigration: Migration = {
  version: 1,
  name: 'baseline',
  sql: [
    `
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
    `,
    `
    INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_version', '1')
    `,
  ],
};

export const allMigrations: readonly Migration[] = [
  baselineMigration,
  authMigration,
  boardProjectsMigration,
  boardStateMigration,
  providerSettingsMigration,
  runsMigration,
  workspaceMigration,
  proposalsMigration,
  reservationOwnerMigration,
  grantClaimsMigration,
  grantBindingMigration,
  commandApprovalsMigration,
  commandApprovalRevisionMigration,
  commandApprovalGrantedDecisionMigration,
  reviewerInvocationsMigration,
  reviewerCancellationMigration,
  reviewerUncertainMigration,
  cycleControlsMigration,
  retryScheduleMigration,
  retryScheduleLocalOnlyMigration,
  retryScheduleWindowStartMigration,
  reviewDispatchRecoveryMigration,
  reviewDispatchBridgeIntentMigration,
  reviewCompletionSnapshotMigration,
  retryScheduleInvocationLinkMigration,
  retryScheduleOwnerPidMigration,
  invocationUsageMigration,
  projectRetentionMigration,
  retentionCleanupIntentsMigration,
  retentionContentClaimsMigration,
  workerHandoffsMigration,
  workerHandoffRemediationMigration,
  providerRetryConfigMigration,
  f6IntentMigration,
  f6ApplyMigration,
  f6ApplyIdentityMigration,
  f6ResolutionsMigration,
  teamExecutionMigration,
  teamExecutionRepairMigration,
  teamExecutionUpgradeMigration,
  teamExecutionUpgrade2Migration,
  teamExecutionUpgrade3Migration,
  integrationMigration,
  integrationMigration53,
  integrationMigration54,
  integrationMigration55,
  integrationMigration56,
  integrationMigration57,
  integrationMigration58,
  integrationMigration59,
  integrationMigration60,
  integrationMigration61,
  integrationMigration62,
  integrationMigration63,
  integrationMigration64,
  integrationMigration65,
  integrationMigration66,
  integrationMigration67,
  integrationMigration68,
  integrationMigration69,
  startModeMigration,
  startModeOwnershipMigration,
  executionReleasesMigration,
  workerStepReservationsMigration,
  workerStepClaimMigration,
  approvalResumeKeyMigration,
  workerStepRootIdentityMigration,
  operationsAccountingMigration,
  conversationMigration,
  queuedMessagesMigration,
  accessPoliciesMigration,
  accessExpansionEventsMigration,
  accessRevisionsMigration,
  attachmentsMigration,
  preferencesMigration,
  retentionSurfacesMigration,
  capacityMigration,
  capacitySegmentsMigration,
  capacityElapsedMigration,
  capacityElapsedTimelineMigration,
  capacityElapsedCoordinateRepairMigration,
  capacityElapsedClockStampMigration,
  capacityElapsedEndRepairCorrectionMigration,
  capacityElapsedSegmentNormalizeMigration,
  capacityElapsedOpenRebaseMigration,
  capacityElapsedOpenOnlyRebaseMigration,
  capacitySegmentBaseMigration,
  capacityClockUnverifiedGapMigration,
  capacityUnverifiedGapClaimsMigration,
  capacityUnverifiedGapEpisodesMigration,
  capacityPendingBoundaryMigration,
  capacityPendingKindMigration,
  archiveMigration,
  lifecycleMigration,
  drainReleaseMigration,
  drainRestartProofMigration,
  agentCatalogueMigration,
  agentCatalogueAutoincrementMigration,
  agentsTeamsMigration,
];
