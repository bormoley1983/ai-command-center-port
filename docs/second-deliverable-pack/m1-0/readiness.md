# M1-0 Readiness Map

The single readiness authority for M1 work items (M1-0 work item 1).
Refreshed against merged `develop` `27c88be5a8099c2ad085502ee8981dcd16b7749a`
(PR #31 merged) on 2026-12-21. This map is updated in place — there is
no second authoritative status document. The seam-level detail behind
each row lives in [seam-matrix.md](seam-matrix.md); the downstream-PR
contract handoff (M1-0.1–M1-0.3) is in
[contract-handoff.md](contract-handoff.md); this map states
whether a task may start, is blocked, or is blocked only on M1-internal
work.

## Headline

- **All F0–F6 implementation is merged** into `develop` at `27c88be`.
- **M0 acceptance is not complete.** Open items: M0-11 offline operator
  attestation (operator-gated); M0-06 live acceptance leg and M0-07
  browser/production-apply leg (evidence open); M0-09 (real-crash
  exactly-once continuation) and M0-10 (product backup/restore)
  recorded PARTIAL/record-only under ADR 0020 / no-route decision.
  None block M1 preparation on merged seams, but M1a/M1b release
  requires full M0 acceptance.
- M1-1a (shared CLI provider contract) is **unblocked**; its work
  item 1 must state the M0-11 status and confirm no hidden M0 dependency
  before coding.

## Readiness map

| M1 task                                | Readiness                       | Blocker / gate                                                                                                                             | What can proceed now                                                                    |
| -------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| **M1-1a** Shared CLI provider contract | **Ready**                       | None for contract work. Release still requires full M0 acceptance.                                                                         | Contract design + fake-driven tests against merged provider settings/probe/launch seams |
| **M1-1b** Codex adapter                | **Blocked on M1-1a**            | M1-1a contract; Codex app-server pin (external)                                                                                            | Fixture preparation; behavioral-reference analysis only                                 |
| **M1-1c** Claude adapter               | **Blocked on M1-1a**            | M1-1a contract; Claude Code CLI pin (external); independent of M1-1b                                                                       | Fixture preparation; behavioral-reference analysis only                                 |
| **M1-2** Git clone onboarding          | **Ready** (seams verified)      | Clone trust policy decision (decision-records D2) — implementation only; no M1-1a gate                                                     | Fixture preparation, sanitized Git env work; implementation after D2                    |
| **M1-3** Multi-area board              | **Ready**                       | Multi-area schema/upgrade contract (M1-internal)                                                                                           | Storage and projection work against merged board/migration seams                        |
| **M1-4** Team execution + scheduling   | **Blocked on M1-internal work** | Required S1/S2/S5 portions; lease/resource-ordering contract (decision-records D3); M1-5 checkpoint contract (no M1-1a gate per task spec) | Graph fixtures; seam usage review                                                       |
| **M1-5** Combined review + apply       | **Blocked on M1-4**             | M1-4 scheduler/lease; M1-5 checkpoint contract                                                                                             | Merge-outcome fixtures; digest-bound review/apply reuse                                 |
| **M1-6** Release verification          | **Blocked**                     | Full M0 acceptance (M0-11, M0-06, M0-07, M0-09, M0-10); M1a evidence for M1b gate                                                          | Checklist preparation only                                                              |

M1-6's two gates are separate per the task spec: **M1a** requires
M1-1a/b/c, M1-2 and M1-3 plus full M0 acceptance; **M1b** requires
M1a evidence and M1-4/M1-5. Checklist preparation only for now.

## Status of the underlying M0 seams

Merged and verified at `27c88be` (see seam matrix for modules/tests):
config guards, loopback, error contract, sessions/CSRF/rate limiting,
mutation guards/idempotency, provider settings/routing/probe,
managed launch/cancellation/reconciliation, workspace registration
and canonical paths, board storage/events/polling, proposals,
independent review and digest-bound acceptance, guarded apply and
rollback, applied-byte verification, DB migrations and verified
backup/restore, capability probes, fixture harness.

Unproven (acceptance open, implementation present or absent per note):
M0-11 offline attestation (no evidence yet); M0-06 live acceptance
leg and M0-07 browser/production-apply legs (see
`docs/test-results/f6/f6-6-closeout-followups.md`); M0-09 exactly-once real-crash
continuation (unsupported — ADR 0020, investigation-only); M0-10
product backup/restore route (does not exist; no feature without
a maintainer decision).

## Re-verification evidence for this refresh

- `npm ci` (fresh worktree had no `node_modules`; first run's one
  failure was a missing `tsx` module).
- Seam subset: 10 suites (auth-routes, sessions, csrf, board-persistence,
  provider-settings-routes, f6-2-apply, f6-4-startup-reconciliation,
  review-dispatch, workspace-registration, m0-07-applied-bytes) — 345
  passed; f6-4 re-run after `npm ci`: 78 passed.
- `npm run typecheck` clean; `npm run lint` clean.
- Whole-PR release review passed at `aacdd72ec7efb7c44bde3b3383f571c7ee18f8c5`
  (request `95357401-274e-4956-9206-f99bb21e282a`).

## Open / blocking items for M1 planning

1. **M0 acceptance gaps** — M0-11 offline attestation (operator-
   gated); M0-06 live acceptance leg; M0-07 browser/production-apply
   leg; M0-09 and M0-10 PARTIAL. All block M1a/M1b release, none
   block preparation.
2. **M0-09 real-crash continuation** — PARTIAL under ADR 0020;
   exactly-once after a real crash is unsupported in this build.
   M1-4/M1-5 recovery expectations must respect investigation-only
   handling of paused uncertain operations.
3. **M0-10 product backup/restore** — no route exists; M1-3/M1-6
   must not assume one without a maintainer decision.
4. **Decision-records D1–D4** — provisional; D2 (clone trust) gates
   M1-2 implementation, D3 (team lease/resource ordering) gates M1-4.
   Each names the test that would change it.
5. **Fixture inventory** — specifications only; fixture code lands in
   the owning implementation PR (task README handoff rule).

## Update discipline

- Any merged M0 seam change flips the relevant seam-matrix row to
  `changed` and re-verifies it in the owning PR (contract change
  process in the seam matrix).
- M1-1a's work item 1 must restate this map's M0-11 status in the
  design PR; do not treat "merged" as "accepted".
