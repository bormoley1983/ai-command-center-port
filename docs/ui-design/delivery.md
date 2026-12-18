# Delivery plan and inventory

Status: proposed; review and approval pending. Implementation remains open.

## Design decisions to agree

1. Approve or revise the Quiet control direction, contrast-tested token samples,
   density and examples at desktop and narrow widths. Values are starting points,
   not a substitute for visual and accessibility review.
2. Confirm whether the standard page width and navigation work for the operator's
   actual workflow. Retention stays in its current selected-project Board context; no new
   navigation destinations are invented.
3. Approve a pinned screenshot platform, browser, font environment and diff
   threshold during UI-0. No universal cross-platform pixel threshold is assumed.
4. Review the [Figma Board sketch](https://www.figma.com/design/ZVDfz5ckQdLc9vFE6bK1Fz)
   and confirm the working destination. Creating and editing the sketch via the
   connected Starter account succeeded. The repository sheets are the durable
   source of requirements; Figma is a visual companion. Check Starter-plan
   capacity and permissions before relying on shared libraries or publishing.

## Current inventory

| ID  | Surface and current owner                                                       | Location               | Design slice |
| --- | ------------------------------------------------------------------------------- | ---------------------- | ------------ |
| S01 | Session loading, first run, sign-in, error (`App`, `LoginForm`)                 | signed-out app         | UI-1         |
| S02 | Shell, API status, navigation, sign-out (`SignedInShell`)                       | signed-in app          | UI-1         |
| S03 | Project registration, selection, board, new card (`Board`)                      | Board view             | UI-2         |
| S04 | Card detail, attempts, finish controls (`Board`)                                | inside Board           | UI-2         |
| S05 | Run list, detail, plans, review and consent (`RunsPanel`)                       | card detail            | UI-3         |
| S06 | Command approval and pending execution (`CommandApprovals`, `PendingExecution`) | selected run           | UI-3         |
| S07 | Metrics, filters, issues (`MetricsDashboard`)                                   | Metrics view           | UI-4         |
| S08 | Retention preview, confirmation, cleanup (`RetentionPanel`)                     | selected-project Board | UI-4         |

These are views and embedded states, not eight new routes or native OS windows.
Inspect the exact current rendering and contracts again at the start of each
slice. F6 recovery controls remain conditional on the accepted route contract;
do not manufacture controls from a design mockup.

## Work breakdown and exit evidence

| Step | Deliverable and dependencies                                                        | Completion evidence                                                                  |
| ---- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| D0   | Inventory and capture current screens; map component and test hooks; document gaps. | Screenshots at 1440, 768, 390; route/state inventory and hook map.                   |
| D1   | Agree visual direction, tokens, components, screen sheets and examples.             | Owner approval, contrast measurements, keyboard/reflow review, independent review.   |
| UI-0 | Establish deterministic screenshot harness and a11y checks, after D0–D1.            | Pinned platform, explicit threshold, initial baselines; automated WCAG checks in CI. |
| UI-1 | Shell, session states and atomic primitives, after UI-0.                            | Tests and captures of normal, loading, error and narrow states.                      |
| UI-2 | Projects, board and card detail, after UI-1.                                        | Board flows, retained selection/drafts, long content and viewport evidence.          |
| UI-3 | Runs, consent and commands, after UI-1 and stable contracts.                        | Approval, busy, stale and error tests; keyboard consent and visual evidence.         |
| UI-4 | Metrics and retention, after UI-1.                                                  | Unknown/mixed currency, deletion preview and excluded records covered.               |
| UI-5 | Combined visual, accessibility and regression review after UI-1–4.                  | All matrix evidence, coverage, build and independent review; resolve findings.       |

Each slice uses tests derived from acceptance criteria first, demonstrates a
meaningful failing test, then implements and verifies the change. Keep current
test IDs, server-authoritative polling, CSRF, idempotency and stale-response
handling. Record actual tests and global and per-module coverage; enforce the
existing 90% lines and branches gates. A screen sheet is not proof of a test.
Parallel work requires explicit authorization, file ownership and coordination.

## Verification matrix

For each surface exercise loading, empty, populated, busy, error, retry and
disabled states where applicable; use sanitized deterministic fixtures. Capture
1440, 768 and 390 CSS px, plus test 320 CSS px reflow and 400% zoom equivalent
from a 1280 CSS px viewport. Check keyboard order and focus, semantic names,
visible status text, contrast, long content and reduced motion. Run the existing
unit/component and browser suites, build and coverage gate. The existing plan
requires `@axe-core/playwright` WCAG 2.2 AA checks in CI; serious, critical and
direct-rule failures block merging, with other findings explicitly dispositioned.
Automation does not replace manual keyboard and screen-reader checks.

## Figma working convention

If editing is available, use one working design file to minimize Starter-plan
overhead, with Foundations, Components and Screens sections or pages according
to actual account limits. Name frames `S03 / Board / desktop / populated` and
components `Button / Primary / Default`; record screen-sheet IDs and revision.
Use local components and token names from the system sheet. Avoid paid library
or multi-editor assumptions; document any permission or capacity limitation.
Never put real credentials, workspace paths, commands containing secrets, or
personal data in frames. Mockups require owner approval and remain subordinate
to the written behavior contracts.
