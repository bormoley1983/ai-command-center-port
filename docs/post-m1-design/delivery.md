# M1-6 handoff and work queue

[Pack and W IDs](README.md) / [First task](first-task.md) / [Engineering contracts](contracts.md)

## Check the actual candidate before assigning work

A delivered handoff can legitimately recommend holding release. The [M1-6 contract](../second-deliverable-pack/tasks/m1-6-release-evidence.md) and [merged evidence](../dev/m1-6-release-evidence.md) answer different questions. The latter holds M1a and production M1b at this revision. The Windows demonstration uses a test backend. The smoke and restore fixes are useful evidence. They cannot establish provider compatibility or permission to modify live files.

Use this as an empty intake checklist for the actual handoff. Record the tested revision, independent verdict, date, enabled platforms, observed failures, issue owner and next check for each row. Replace each assumption with a link to the actual outcome. This is a planning baseline, with every box deliberately open.

**Merged through PR #51 (f378dfd).** M2 S3/S4 landed in #51; P09 operations in #43; P08 D3c in #49; D7a-D7b in #50. Next scheduled, in parallel from f378dfd: M2 S5 (durable accounting; depends on H0 + P09, both landed) and R2 (privacy and retention; prerequisite for D6a). D6a-D6c and D5a/D5c remain blocked on R2/R3 and S5 respectively.

**Handoff on [develop](https://github.com/bormoley1983/ai-command-center-port/tree/876b2d608b0dd7ecb9e3e698917b5dda55ac520b).** [PR #33](https://github.com/bormoley1983/ai-command-center-port/pull/33) merged as 1d60f11. Its [release report](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/docs/dev/m1-6-release-evidence.md) matches the merged file. M1a still needs the M0-11 offline operator run, a supported installed CLI configuration and live onboarding evidence. The candidate records partial A01, A02 and A04, a blocked A03 and a blocked A09. Recheck a populated database with an actual reorder during a pending decision. A move or a restore drill alone cannot close the board upgrade case. M1b remains held for production. Keep the current live demo labeled demo-only.

- [ ] **H0 Integration.** Compare the intended release revision with the merged #33 baseline. Inventory M1-1c, clone, area board, team and combined review by reachable code, registered routes, UI controls and tests. Inspect one ordered migration registry and all deployed checksums. Upgrade populated boards with an active decision, reload and restore from an independent backup. Check interleaved clone, board and scheduler upgrades. Reconcile before assigning new schema numbers.
- [ ] **H1 First slice.** Close the [M0 matrix](../first-deliverable-pack/development-plan.md#acceptance-matrix), including live decision, browser and byte comparison, actual OS proof, recovery, retained history and an operator-attested Windows offline run with local LiteLLM. Carry [ADR 0020](../decisions/0020-f6-5-acceptance-scope-decision.md) limitations explicitly. Record each owner's disposition, including the outstanding F5 cases.
- [ ] **H2 Daily use.** On the combined tree re-run [A01-A04 and A09](../second-deliverable-pack/development-plan.md#acceptance-cases). Record host pin, login, permitted read, malformed and interrupted streams, SSH and HTTPS clone with host credentials, board upgrade mid-approval and both CLIs absent. Capture an independent M1a release decision after H1.
- [ ] **H3 Teams.** Verify A05-A08 on the supported Windows candidate. Include disjoint work, an overlapping reservation, child restart, fresh combined verification and review after conflict, changed originals, partial-write recovery, exact bytes and usage across retry. Record M1b separately after H2. Test-only apply remains demo evidence.
- [ ] **H4 Release record.** Reproduce clean install, migration and rollback drill. Record the SHA, lockfile, provider/OS matrix, three-platform CI, coverage, skips and limitations, supported modes, runbook, independent findings and verification of fixes. Revalidate after changes to the candidate. Record a go or hold for each supported mode.

### Work allowed by the result

| Evidence | Start | Keep blocked |
| --- | --- | --- |
| Branches still separate | Reconcile schemas and adapter contracts. Build read-only fixtures for D1a, D2 and D3. Begin platform proof. | Claiming A1-A5 readiness from branch evidence. |
| H0 integrated, H1 or H2 open | Ship verified setup, saving, read-only analysis and triage independently on supported modes. Fix the failing gate in its original task. | Advertising full M1a. Keep missing provider actions explained and unavailable. |
| H2 passes, H3 open | Use single-worker modes that passed. Show team plan previews only where supported. Develop scheduler tests in isolation. | Production team dispatch, unverified write paths and automatic conflict application. |
| H1-H4 pass | Run D1d on each proven workspace/mode. Enable that combination only. Continue M2 rollout by the policy evidence below. | Inferring cross-platform support from one OS or an adapter version change. |

**Run mode dependency.** P02 delivers the [Manual and YOLO switch](start-mode.md), Manual default, placement, launch request and Start. P03 connects Proceed and automatic release of approved work. P07 projects the pending reason and P09 reconciles ownership. Run MODE-01 through MODE-10 on the combined tree. Keep automatic dispatch disabled until the integrated scheduler checks mode revision at claim time.

## First implementation queue

Target a branch from fresh develop per PR. Use one owner per row, with the indicated discipline responsible for its review packet. Split a row when its test or rollback boundary differs. Every test name below is proposed. A green unit fixture alone cannot close the browser journey.

| Order and owner | Entry condition and change boundary | Red case first, then observable exit |
| --- | --- | --- |
| H0 / integration | M1-6 evidence published. Pin final revision and record supported branches and provider matrix. | Populated pre-M1 database misses one area or adapter on upgrade. All registered features survive upgrade, restore and restart. |
| P01 / provider UI | H0 settings route and authenticated shell. Implement [D1a](first-task.md#setup) with setup, probe and stale-write handling. | Fresh login cannot discover configuration. Save, probe a bad alias, recover with both CLIs disabled, reject a stale save. |
| P02 / board | P01 and the integrated card contract. Implement D1b save, retry, assignment, goal and effective plan preview. | A lost create response duplicates work. Reload a second tab and see one goal and one draft run. |
| P03 / execution | P02. Inventory the service-owned transition drivers. Add only missing typed reads and explicit worker actions. | A plan is approved but no worker progresses. Demonstrate read-only proposal, question, denial and independent review from ordinary controls. |
| P04 / review UI | P03. Complete D1c findings, checks, revision selection, rejection and analysis acceptance. | A second tab replaces a proposal during inspection. Stale decision rejected, prior history preserved, fresh analysis accepted once. |
| P05 / platform | Start with H0 independent of P01. Address [ADR 0014](../decisions/0014-f6-os-primitive-selection-and-proof.md) per platform, operation and volume. | A target swap during write changes the wrong file. Require real identity-bound behavior fixtures, restart reconciliation, independent proof and a fresh per-workspace probe. Keep that operation off when any proof is missing. |
| P06 / application | P04 read surface, P05 for writes. D1d unavailable state, verified application and conflict recovery for single-worker, then teams after H3. | Preserve an unrelated edit and refuse an old digest. Demonstrate verified originals and rollback with a failure after the first of two files. |
| P07 / board projection | H0, stable card/run event identities. D2a and D2b with the [projection contract](contracts.md#board-read-model). | Waiting task in another project is hidden. Navigate to it, answer, return and handle a newer result in another tab. |
| P08 / conversation | P02, privacy extension and recovery. Deliver D3a text history and drafts, then D3b queued input as separate changes. | Switch projects while typing and reconnect during send. Draft and queued text reach only the intended task exactly once as records. |
| P09 / operations | P07 plus recovery ownership. Deliver D2c, D6c and S5 active-run visibility. | Restart with an unknown owner. Reservation remains held, budget counted and recovery reachable without a duplicate child. |

**Recommended first iteration.** Complete H0 and P01-P02. Demonstrate registration, a local provider and one saved plan. In the next iteration prioritize P03-P04 and P07. P05 can progress with isolated platform ownership during either iteration. P06 depends on proof. The first usable read-only milestone is an independently reviewed, accepted analysis that survives restart. The first write milestone requires verified original bytes. Preserve the project's existing release gates for both.

## Scheduling beyond the first iteration

| Work item | Dependencies | Completion fixture and gate |
| --- | --- | --- |
| M2 S1/S2 | H0 and M1 role inventory. Start before any new mode. | Access preview matches execution on each OS. Explicitly refuse unsupported modes. Distinguish read authority, approvals and containment. |
| M2 S5 | H0 and P09. Land durable accounting before enabling expanded teams. | Two independent schedulers respect a shared limit and account for waiting, retry and uncertain ownership after restart. |
| M2 S3 | S1, S2 and proven workspace operations. Landed in PR #51 (f378dfd). | Separate branch, commit and push decisions. Reconcile uncertain push before retry. |
| M2 S4 and D5b | S1, S2, S5. Local/offline tests from the first routing change. | Hand off only approved data, return to the local worker, and pause on revoked permission or budget. Quota-based selection remains optional. |
| D3c and D4a-D4d | P08, S1, R2 and model capability evidence. | Deliver text-only handoff first. Then documents, knowledge edits and versioned agent exchange. Test access loss and duplicate transfer. |
| D5a and D5c | P04, P09, S1-S5 and supported A4/A5. Writes also require P06 and H3. | Run a selected compatible team, restart a blocked child and require independent review of the final combined result. |
| D6a-D6c | P07-P09, R2, R3. | Restore a task with its references, reconcile metrics and reopen after shutdown. R4 requires these release fixtures on supported platforms. |
| D7a-D7b | D3a and accessibility fixtures. | Exercise text shortcuts and appearance independently of optional voice or language support. |
| R1-R4 and D8 | R2 and R3 start with D1. R1 follows local authentication tests. R4 needs the platform and recovery matrix. | Demonstrate LAN trust, offline routing, privacy and packaging separately. D8 decisions can remain deferred with a documented substitute. |

## Deployment boundaries and MVP trace

| Current requirement | Accountable work stream | Evidence required alongside the original workflow |
| --- | --- | --- |
| A1-A3 and V2-V4 | H0, P01-P03, P07 | A registered folder and an approved remote clone open on the integrated board with their history. The operator can choose an eligible role and find its question from another project. |
| A4-A5, V5-V6 | H1-H3, P04-P06, D5 | Corrected work receives a new review, exact consent and a supported application. Rejected work leaves the folder untouched. |
| S1-S2 and S5 | M2 policy and recovery | At launch compare the visible access summary to audited effective operations. Claim accounting survives a crash. Missing platform evidence produces a visible, enforceable pause. |
| S3-S4 | M2 Git and disclosure. Landed in PR #51 (f378dfd). | Exercise authorized, refused and stale publication and cloud choices. Verify separately that revoked authority cannot be reused after a restart. |
| R1 | LAN service plus D8c | Authenticated HTTPS with supplied and generated certificates. Optional device pairing may stay out. |
| R2 | History and privacy from P01 onward | Preview, hold, delete, clean up and restore every eligible surface consistently. Distinguish archive and private drafts. |
| R3 | Local execution from P01 onward | Interrupt networking on the real Windows candidate with both optional adapters off. Show accepted local result and zero unintended fallback. |
| R4 | Release owner and supported platform test leads | Launcher, update, backup, recovery, uninstall and capability matrix on clean machines. Record unimplemented modes in release notes. |

### Proposed gate reviews

**Before P01 starts**, review H0 and freeze the API inventory, test seed and owner of each unsupported path. **Before P02 writes schema**, disposition ADR 0021 and the single foreground launch rule. **Before opening a new execution path**, complete S1 and S2 for the exact operation and target. **Before enabling file changes**, require the accepted ADR 0014 evidence for each enabled workspace. **Before enabling a new data destination**, review route disclosure and the R2 data inventory. These gates narrow the proposed patches to their own release risks. Already supported analysis remains independently testable.

**Fallback for the first iteration.** If the integrated candidate lacks the clone service, expose folder registration and state why clone is unavailable. If areas are missing keep the current default area and hide unsupported movement. If no adapter can perform a role, keep the goal editable and show a configuration link. If a proposed driver needs a new provider capability, return that work to the provider package. Avoid simulating a worker by manually completing an attempt.

**Operational cutoff.** Work first through P04 and P07, then prioritize the earliest unmet S1-S5 dependencies. Pull forward D3a text history where needed for review and retention. Schedule R1-R4 before public release. Keep the agent catalogue, extra team presets, appearance, interchange, speech and optional integrations independently schedulable. The first release decision is based on the owner-approved scope and evidence. It does not depend on satisfying every deferred source convenience.

### Review responsibilities

The board maintainer checks projected stages and card movement. The execution maintainer verifies the Manual hold and YOLO dispatch against the integrated service, including the stale-mode race. The platform maintainer owns workspace evidence per operation. The operator provides real provider, offline and restore attestations. Independent review covers the whole candidate and verifies resolved findings. Keep optional compatibility decisions separate from required LAN support.

## Engineering checklist for each patch

- Re-read the relevant spec, upstream test inventory and current routes. Name touched code, fixtures, migration ownership, rollback and the unsupported case. Review the [ownership rules](../../AGENTS.md) before parallelizing changes to board, routes, migration registry, lifecycle or CI. Coordinate with any active M1 remediation. Integrate one schema edit at a time.
- Begin with the named red case through the normal entry point. Test the smallest passing behavior, then refactor. Add domain and persistence tests, authenticated API checks, real browser navigation, OS behavior and restart injection where applicable. Reuse the [browser suite](https://github.com/bormoley1983/ai-command-center-port/tree/841f01ae7def0731f6a6ce1a466f231a513e250f/tests/e2e) and [source scenario triage](../upstream-test-triage.md). Reference adapted upstream behavior and sanitize fixtures under the [reuse rules](../source-reuse.md).
- Run the candidate's clean install, lint, type check, format, build, coverage, distribution smoke and relevant browser jobs per [development setup](../dev/development.md). Gate 90% lines and branches globally and per first-party module, including the client and unimported code. Publish exact counts and platform reports. For platform gaps use dedicated OS evidence or an independently reviewed, narrowly bounded exception with follow-up.
- Save a revision-pinned receipt with prerequisite versions, seed, steps, actual observable result, negative result, timing, SHA, CI, tested modes, coverage, skipped cases, limitations and independent review. Store synthetic evidence and release decisions under tracked docs. Keep credentials, private files and raw conversations out. Roll back feature exposure first, let owned work reconcile, then follow the verified backup procedure. A disabled feature must still permit reading its prior decisions and recovery instructions.
- Close a package only after independent review of the combined candidate and verification of fixes. Keep the previous gate open when a downstream control has no executable backend.

## Rehearsal fixture

Use Windows, a clean local account, one Git and one plain folder with identical card titles, a deterministic provider and two browser sessions. Seed one manual success, an unanswered run and a newer unread result. In Git include staged, unstaged and untracked files. Record their bytes and index before running. The task changes one synthetic text value in each of two files and asks which label to use. The read-only variant proposes the same explanation without edits.

1. Disable both CLIs and internet. Plan locally, deny a command, ask for a revised plan, answer the question, then allow a bounded check only on a supported platform.
2. Close the tab after approval. Restore the task by project and card identity. Open the reviewer findings and the new revision. Reject the first attempt. Re-run the same brief on a new attempt with a recorded parent.
3. Change one original externally between viewing and acceptance. Require fresh conflict handling, review and acceptance. Capture the safe unavailable result on unproven systems. For a proven mode, interrupt after the first operation and verify recovery, then compare final bytes and untouched paths.
4. Repeat with local LiteLLM and the operator's independently managed model on Windows. Repeat the board segment by keyboard, at narrow width and across restart. For M1b add the conflicting child case and worker attribution. Capture the exact enabled-mode matrix on the same SHA.
