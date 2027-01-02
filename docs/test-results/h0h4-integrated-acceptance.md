# H0-H4 Integrated acceptance — evidence (2027-01-02)

Candidate: base `40c220f275a7b0d4d48e795e38570b377fb6582f` (origin/develop),
branch `feat/h0h4-integrated-acceptance`, Windows 11, Node v26.15.1.
No product behaviour changed in this iteration; acceptance items stay
open until their checks pass on the integrated candidate.

## Automated evidence produced

| Check                                                           | Command                                                                  | Result                                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| H0 shared migration order + idempotency, offline adapter gating | `npx vitest run tests/integration/h0h4-integrated-candidate.test.ts`     | PASS 2/2 (new)                                                                                                                                      |
| Populated upgrade (pre-existing)                                | `tests/integration/m1-6-a04-populated-upgrade.test.ts` (full suite)      | See m1-6-release-evidence.md; re-run in full gate below                                                                                             |
| Offline software gate (both CLIs off)                           | `npx tsx scripts/r3-offline-rehearsal.ts --out .agent-work/h0h4-r3.json` | PASS `allPassed: true` (receipt in `.agent-work/`, machine-local)                                                                                   |
| Live-operator inventory probe (report-only)                     | `node scripts/h0h4-evidence-probe.mjs --out .agent-work/h0h4-probe.json` | git 2.56.1.windows.1, codex-cli 0.180.0 (≠ pinned 0.179.0, so installed-auth smoke not claimed), claude 2.1.358; no SSH agent/proxy/LiteLLM key env |

## Pending — live Windows operator evidence (not fabricated)

- M1-A03: live SSH and HTTPS clone — no clone implementation/tests exist
  in the repo and no authorized remote was available; scripted probe only.
- M1-A01/A09, H1/H2: installed-auth Codex/Claude read-only smoke and
  physical offline rehearsal (network interrupt, both CLIs off).
- H3: disjoint/overlapping live team work, child restart, conflict
  correction, fresh combined review, verified bytes on Windows candidate.
- H4: install/migration/recovery/rollback reproduction on a clean
  Windows candidate; platform/coverage figures from the gate below
  (this machine only).

## Standard gate (final HEAD, 2027-01-02)

| Command                                          | Result                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm ci`                                         | PASS (koffi install-scripts blocked by policy, as before)                                                                                                                                                                                                                                |
| `npm run lint`                                   | PASS                                                                                                                                                                                                                                                                                     |
| `npm run typecheck`                              | PASS                                                                                                                                                                                                                                                                                     |
| `npm run format:check`                           | PASS                                                                                                                                                                                                                                                                                     |
| `npm run build`                                  | PASS                                                                                                                                                                                                                                                                                     |
| `npm run test:coverage` (incl. `coverage:check`) | PASS — 319 passed / 3 skipped files, 5023 passed / 40 skipped tests; global 96.82% lines / 92.92% branches; all 304 production modules >=90%. First run had 1 flaky failure in `f6-2-identity-safety.test.ts` (passes 25/25 isolated and in rerun; no product change in this iteration). |
| `npm run smoke:dist`                             | PASS (`smoke:dist OK`)                                                                                                                                                                                                                                                                   |
