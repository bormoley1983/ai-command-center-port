# ADR 0021 - Board presentation and run authority after M1

**Status: Proposed for independent review.** This record proposes a boundary for planning. It grants no new execution, network or retention authority.

The operator requested switchable board execution and manual Start or Proceed. Project scope, triggers and defaults are proposals for review.

## Context

The [source board](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Workspace.swift) presents five normal stages and a waiting-for-answer condition. The [port card](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/board/cards.ts) and [run lifecycle](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/runs/lifecycle.ts) have different histories. A card can have a manual attempt, a rejected run and a later proposal. A single mutable status would lose the distinctions required for review, crash reconciliation and exact-byte consent.

## Proposed choice

Derive lanes and pending work from persisted evidence in one consistent read. Assign areas, roles, priority and favorites through ordinary versioned card actions. Use the existing run, decision, reservation, review and recovery commands to change execution. [Manual and YOLO](../post-m1-design/start-mode.md) govern dispatch. A deliberate queue move can request a launch in YOLO. Manual saves placement until Start and uses Proceed at the next eligible step. Refresh, sorting and read receipts cannot launch work or supply a safety decision. Keep the run identity and latest result revision visible. Route ambiguous ownership to recovery before permitting another effect.

Use the same local browser and domain services for provider setup, card detail and the attention queue. Keep work durable across tabs. Persist actor-scoped user content separately from operational logs. Bind any proposed launch to one frozen context and approved policy. Use the existing cursor, event and mutation conventions. New data projections are rebuildable from authoritative records. ADRs 0007, 0010, 0014 and 0019 still apply.

## Alternatives and cost

- Writing a board column from the last callback is cheap but lets a late response hide a newer decision. Making the board status another engine would require cross-store reconciliation on every transition.
- Rebuilding a native desktop and companion protocol first would postpone the browser outcome and create two ownership paths for consent. A browser projection adds read queries and a stale-state contract. Paging, a reconciliation path, two-tab tests and a rebuild drill are required.
- A second execution service for UI jobs could scale independently but would duplicate the existing process ownership and migration boundary. Keep the single-service design until measured pressure warrants another decision.

## Verification and reopening

Use the [board mapping](../post-m1-design/screens.md#board), [data contract](../post-m1-design/contracts.md) and [delivery checks](../post-m1-design/delivery.md). Require approval of projection precedence, terminal-card behavior, draft retention and the launch transaction before shipping their dependent changes. Revisit if shared accounts, true multi-owner editing, a second service or legacy synchronization is accepted. Record separate decisions before materially changing containment, automatic grants, disclosure, cross-device access or file mutation.
