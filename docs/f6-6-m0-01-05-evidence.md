# F6-6 slice 1 — M0-01 to M0-05 revision-pinned evidence matrix

- Slice: F6-6, first bounded slice (M0-01–M0-05 only). M0-06–M0-11 are out of
  scope for this slice and are not claimed by it.
- Candidate HEAD: `c81cddfcf821f8555af269ed6f95acd6af57ddad`
  (branch `feat/f6-integration-recovery`).
- Criteria source: `docs/first-deliverable-pack/development-plan.md` § Acceptance
  matrix; F6-6 section of `docs/first-deliverable-pack/f6-development-plan.md`.
- Rule: an entry is `VERIFIED` only where automated evidence exists at the
  candidate HEAD. Human-gated or cross-platform evidence that has not been
  collected is recorded as `GAP` — never claimed.

## Matrix

| Case  | Criterion (summary)                                                                                                                                                                                                                                                   | Evidence at candidate HEAD                                                                                                                                                                                                                                                                                                                                                                                                                      | Status                                                                                 |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| M0-01 | Fresh install, account create/login, host reset revokes all sessions, projects preserved; invalid cookie/origin/host refused                                                                                                                                          | `docs/dev/done/f1-bootstrap-transcript.md` (M0-01 criteria → evidence map); `tests/integration/auth-routes.test.ts`, `tests/integration/account-store.test.ts`, `tests/integration/auth-migrations.test.ts`, `tests/integration/host-auth.test.ts`, `tests/integration/host-auth-io.test.ts`                                                                                                                                                    | VERIFIED (automated)                                                                   |
| M0-02 | Git (staged/modified/untracked) + non-Git registration; approved snapshot vs eligible live files; duplicate aliases/overlapping roots rejected; restart recovers board/card data                                                                                      | `docs/dev/done/f2-board-evidence.md`; `tests/integration/board-persistence.test.ts`, `tests/integration/workspace-snapshot.test.ts`, `tests/unit/workspace-snapshot-race.test.ts`                                                                                                                                                                                                                                                               | VERIFIED (automated)                                                                   |
| M0-03 | Configure LiteLLM, plan approval; unsupported tool calling, endpoint auth errors, forbidden reviewer routes actionable; replayed mutations/approvals do not start extra work                                                                                          | Deterministic-fake half: `docs/f3-provider-evidence.md`; `tests/integration/provider-settings-routes.test.ts`, `tests/unit/provider-settings.test.ts`, `tests/unit/provider-client.test.ts`, `tests/unit/provider-probe.test.ts`, `tests/integration/provider-probe-routes.test.ts`, `tests/integration/run-routes.test.ts`. Real configured Windows LiteLLM demonstration: **not collected** — tracked as Gap D in `docs/dev/f6-human-gaps.md` | PARTIAL — fake half verified; real Windows demonstration GAP                           |
| M0-04 | Allowed edit proposed, scope expansion tried; command declined then different current command approved; exact payload identity, no credential inheritance, containment status; unavailable containment → pause + separately granted unrestricted path where supported | `tests/unit/f6-1-policy.test.ts`, `tests/integration/command-orchestration.test.ts`, `tests/integration/command-routes.test.ts`, `tests/unit/capabilities.test.ts`, `tests/unit/progress-log-capability-gate.test.ts`; capability determination in `docs/f0-capability-matrix.md` and `docs/dev/f6-0-baseline-fault-model.md` §3 (C1–C10, ADR 0014)                                                                                             | VERIFIED (automated; per-OS live capability status remains platform-probed at runtime) |
| M0-05 | Traversal, ancestor link swaps, hard links, reparse points, mode/case collisions, protected paths; unverifiable path identity pauses/fails before mutation                                                                                                            | `tests/integration/f6-2-identity-safety.test.ts`, `tests/integration/f6-2-fixture-matrix.test.ts`, `tests/integration/f6-2-apply.test.ts`, `tests/unit/f6-1-preflight.test.ts`, `tests/unit/f6-1-preflight-mocked-fs.test.ts`; fail-closed probes in `docs/f0-capability-matrix.md`                                                                                                                                                             | VERIFIED (automated, synthetic fixtures)                                               |

## Capability matrix pinning

- Authoritative capability definition: `docs/f0-capability-matrix.md`
  (fail-closed probes in `src/server/capabilities/index.ts`; unsupported or
  unproven means disabled).
- F6 OS-primitive selection and proof: ADR 0014
  (`docs/decisions/0014-f6-os-primitive-selection-and-proof.md`) and
  `docs/dev/f6-0-baseline-fault-model.md` §3.
- No capability was re-probed or re-claimed in this slice; per-OS live status
  is determined at runtime by the probes.

## Known gaps carried forward (not claimed)

1. M0-03 real configured Windows LiteLLM demonstration (Gap D,
   `docs/dev/f6-human-gaps.md`) — human/operator-gated.
2. Three-platform CI run of the M0-01–M0-05 suites — not executed in this
   turn; the matrix above is evidence at the Windows candidate HEAD only.
3. M0-06–M0-11: separate F6-6 slices; M0-11 additionally requires a
   sanitized offline Windows manual run, which a deterministic CI
   substitute does not replace.
