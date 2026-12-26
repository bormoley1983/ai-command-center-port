/**
 * P05 independent proof entry point: run `npm run proof:p05 -- <workspaceDir>`
 * (or `npx tsx scripts/p05-platform-proof.ts <workspaceDir>`). Prints the
 * PlatformProof JSON (fresh per-workspace probe, real backend fixtures,
 * target-swap red case, restart reconciliation) and exits 0 only when
 * every check passed. Enablement is always reported as disabled unless
 * all ADR 0014 §3 gates are externally evidenced — this script never
 * enables an operation.
 */
import {
  defaultPlatformProof,
  evaluateEnablement,
  isOperationEnabled,
} from '../src/server/workspace/platform-proof.js';

const workspaceDir = process.argv[2];
if (!workspaceDir) {
  console.error('usage: p05-platform-proof <workspaceDir>');
  process.exit(2);
}
const proof = defaultPlatformProof(workspaceDir);
if (!proof) {
  console.log(
    JSON.stringify({
      platform: process.platform,
      enabled: false,
      reason: 'no identity-bound backend for this platform',
    }),
  );
  process.exit(1);
}
const allPassed =
  proof.checks.every((c) => c.passed) &&
  proof.probe.available &&
  proof.sameVolume &&
  !proof.crossVolumeEnabled;
console.log(
  JSON.stringify(
    {
      ...proof,
      enabled: evaluateEnablement(
        proof,
        {},
        {
          platform: proof.platform,
          workspaceIdentity: proof.workspaceIdentity,
        },
      ),
      operationsEnabled: Object.fromEntries(
        (['create', 'edit', 'delete', 'move'] as const).map((op) => [
          op,
          isOperationEnabled(
            proof,
            op,
            {},
            {
              platform: proof.platform,
              workspaceIdentity: proof.workspaceIdentity,
            },
          ),
        ]),
      ),
    },
    null,
    2,
  ),
);
process.exit(allPassed ? 0 : 1);
