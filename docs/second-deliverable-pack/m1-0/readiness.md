# M1-0 Readiness and Gating Map

> **Historical snapshot:** the statuses below predate merged F1–F4 and the F5/F6 planning work. They are not current readiness evidence. See the [detailed delivery plan](../detailed-delivery-plan.md) for the reviewed baseline. M1-0 must refresh this map and its seam-level evidence against the merged implementation before dependent features are enabled.

M1-0.1 requires that each downstream task can name its consumed M0 seams
and evidence, or the missing prerequisite that keeps it gated. The
[seam matrix](seam-matrix.md) carries the seam-level detail; this file is
the readiness view and the update point as seams land.

## M1-0 acceptance mapping

| ID     | Where satisfied                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-0.1 | Per-consumer seam map (seam-matrix.md) + gating map below: every task names consumed seams with verification, or the missing prerequisite                                              |
| M1-0.2 | [Fixture inventory](fixture-inventory.md): every set reproducible without subscriptions/real data/host credentials; upstream-adjusted cases cite revision + modifications              |
| M1-0.3 | Contract change process (seam-matrix.md, last section) + [decision records](decision-records.md): consumer list, backward-compatibility decision, verification, migration/restore path |

## Gating map

| Task  | Consumed M0 seams (state)                                                                                                                                                                                                          | Missing prerequisite keeping it gated       | Ready now                                            |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| M1-0  | —                                                                                                                                                                                                                                  | —                                           | yes — this record set                                |
| M1-1a | F0 capability probes / error envelope / config guards (verified, pending merge); F1 auth owner config (pending); F3 provider + durable events (pending); F4/F6 process ownership + reconciliation (pending, verification required) | F1, F3, F4/F6 implemented + merged          | CLI event fixture authoring (static samples)         |
| M1-1b | M1-1a (pending); Codex app-server pin (external)                                                                                                                                                                                   | M1-1a; installed-auth smoke is manual       | CLI samples                                          |
| M1-1c | M1-1a (pending); Claude CLI pin (external); independent of M1-1b                                                                                                                                                                   | M1-1a; installed-auth smoke is manual       | CLI samples                                          |
| M1-2  | F0 sanitized Git env + harness + git probe (verified, pending merge); F1 auth (pending); F2 registration (pending); F4 managed process/workspace (pending); F6 recoverable ops (pending)                                           | F1, F2, F4, F6                              | disposable-remote fixture base (F0 harness verified) |
| M1-3  | F0 migration mechanics + verified backup/restore + board spike patterns (verified, pending merge); F1 sessions (pending); F2 board storage (pending); F3–F5 projections (pending)                                                  | F1, F2 — storage work begins once available | upgrade mechanics harness                            |
| M1-4  | verified F4–F6 workspace/policy/recovery (pending); S1/S2/S5 portions (pending); M1-5 checkpoint contract (pending)                                                                                                                | all of the above                            | dependency graph fixtures                            |
| M1-5  | M1-4 (pending); F5/F6 proposals, review, guarded apply (pending)                                                                                                                                                                   | all of the above                            | merge-outcome fixtures                               |
| M1-6  | full M0 acceptance (F0 pending review; F1–F6 pending); M1a/M1b evidence                                                                                                                                                            | everything; runs separately at M1a and M1b  | —                                                    |

## What proceeds now (per task handoffs)

- M1-1 and M1-2 fixture preparation before the process gates are ready
  (static CLI samples; disposable-remote fixture base) — lands on the F0
  implementation-branch harness or after PR #7 merges, and is cited from
  the owning implementation PR.
- This record set is the M1-0 delivery; it merges independently of PR #7
  (docs-only, branched from `develop` @ `e8b08cc`).

## Update procedure when a seam lands

1. Flip the seam state in the matrix (`pending` → `verified` with the
   verifying commit/test, or → `changed` with the contract-change process
   applied).
2. Update dependent fixtures (task README rule) and note the change here.
3. Reconfirm baseline compatibility before implementing a patch whose
   dependency changed (M1 plan rule): re-read the seam's exports/tests
   against merged code — never against this record alone.
4. Decision records (D1–D4) stay provisional until their gating test
   exists; a reopening test firing amends the decision in the owning
   task's PR, per M1-0.3.
