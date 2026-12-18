# Stylish UI implementation plan

Status: proposed implementation plan.
Snapshot: 2026-12-18.

Detailed proposed design contracts, screen sheets, delivery checkpoints and a
reusable screen template are in [UI design specifications](../ui-design/README.md).
They are design proposals awaiting owner and independent review; they do not
represent implemented behavior or completion of UI-0.

## Problem

The application currently uses React for behavior, but the browser presentation
is only a baseline browser-styled interface plus a small functional
`board.css`. It does not provide a coherent app shell, visual hierarchy,
consistent controls, rich state presentation, or responsive dashboard-level
layout. The UI must be modernized without weakening existing security,
idempotency, recovery, approval or accessibility behavior.

## Goal

Deliver a polished, professional, local-first operator interface while preserving
all existing route contracts and test IDs.

Required outcomes:

- Cohesive visual language across sign-in, board, runs, command approvals,
  metrics, retention and recovery surfaces.
- Fast, readable hierarchy for active, blocked and terminal states.
- Desktop-first layout that remains usable at narrow widths and with keyboard.
- Visible connection, mutation, loading, error and retry states.
- WCAG-oriented contrast, focus, semantic controls and non-color state cues.
- No new credentials or secret storage in the browser.
- No optimistic mutation; server state remains authoritative.
- Existing Playwright and jsdom behavior contracts remain green.

## Non-goals

- Replacing React or introducing a component framework solely for styling.
- Changing API schemas or lifecycle semantics.
- Adding new product features beyond presentation and existing control grouping.
- Replacing server-authoritative polling or idempotency behavior.
- Using remote fonts or runtime assets that require internet access.
- Implementing LAN, relay or desktop packaging as part of the UI task.

## Recommended visual direction

Use a restrained dark-first command-center aesthetic:

- Near-black graphite app canvas.
- Charcoal elevated surfaces with subtle borders and shadows.
- Indigo-violet accent for primary actions and active selection.
- Emerald for healthy/accepted states.
- Amber for waiting/paused states.
- Red for failed/rejected/error states.
- A local system font stack with tabular numerals for run IDs and metrics.
- Compact but readable spacing, with generous empty and detail states.
- Status text and icons plus color, never color alone.

Provide a light theme only if it can meet the same contrast and component
contracts with negligible complexity. Do not introduce a theme toggle until
the system tokens and both surfaces are verified.

## Architecture

Create a small dependency-free design system in the client:

```text
src/client/styles/
  tokens.css
  base.css
  components.css
  app-shell.css
  board.css
  runs.css
  metrics.css
  retention.css
  responsive.css
```

Rules:

- Move the existing board styling out of a single growing CSS file.
- Use CSS custom properties for color, spacing, typography, radius, shadow and
  motion.
- Keep component class names semantic and reusable.
- Keep layout data/test hooks unchanged unless a test is intentionally updated.
- Preserve each React component's behavior and API calls.
- Prefer native HTML elements, CSS and existing React components over a UI library.
- Support `prefers-reduced-motion` and visible `:focus-visible` styles.
- Avoid glassmorphism, excessive gradients, and decorative motion.

## Information architecture

Redesign the signed-in shell, not the routes:

- App brand/header with online state and signed-in identity.
- Primary navigation for Board and Metrics.
- Clear sign-out action in the header or account menu.
- Main content in a bounded responsive workspace.
- Secondary page-specific navigation and breadcrumbs where appropriate.
- Stable project/card context so context switching remains obvious.

Board view:

- Project header and project picker.
- Prominent add-project and new-card actions.
- Card summary grid with clear lifecycle/status markers.
- Card detail page with back navigation, attempt history and run history.
- Explicit empty, loading and reconnecting states.

Run view:

- Run list and selected run detail as a two-pane desktop layout within the
  existing card-detail screen. Do not introduce or imply undocumented routes;
  the `RunsPanel` remains mounted through the existing board component contract.
- Compact lifecycle timeline or state rail.
- Plan revisions shown as structured cards.
- Command approval, pending execution and cycle-cap consent displayed as
  dedicated, high-salience panels.
- Approval actions visually distinct from destructive/denial actions.
- Rejection, pause and recovery states include plain-language consequences.

Metrics and retention:

- Summary cards for key totals.
- Filter controls with one clear apply/reset interaction.
- Tables that collapse to readable cards on narrow screens.
- Destructive retention actions remain confirmation-oriented and visually
  secondary until explicitly invoked.

## Implementation phases

### UI-0: Contract and baseline

1. Capture the current UI at 1440 px, 768 px and 390 px widths.
2. Capture login, first-run, board, card detail, run detail, metrics and
   retention states.
3. Document component inventory, missing states and test-ID dependencies.
4. Define tokens and the approved visual direction.
5. Establish visual regression baselines without adding nondeterministic
   screenshots to normal unit tests.

Exit evidence:

- Visual baseline inventory.
- Token and component contract.
- Responsive breakpoint matrix.
- Accessibility checklist.

### UI-1: Global shell and foundations

1. Add tokens, reset/base styles and global typography.
2. Rebuild `App.tsx` page states and `SignedInShell.tsx` chrome.
3. Style login, first-run, connection and session-error states.
4. Add unified button, input, select, alert, badge and panel components as
   reusable CSS patterns.

Exit evidence:

- Signed-out and signed-in shells polished at all target widths.
- Existing login/session jsdom tests remain green.
- Keyboard focus and reduced motion verified.

### UI-2: Board and project experience

1. Restyle project registration and project strategy information.
2. Convert the card grid into a consistent board/worklist presentation.
3. Improve card detail hierarchy, lifecycle controls and attempt history.
4. Preserve card and project selection state across view switches.

Exit evidence:

- Playwright board flows remain green.
- No stale-response, retry or idempotency behavior changes.
- Empty, loading, error and narrow-width states pass.

### UI-3: Runs and approval experience

1. Add structured run list/detail layouts.
2. Style plan revisions, role/read scope, commands and state badges.
3. Create dedicated command approval and pending-execution surfaces.
4. Create dedicated cycle-cap and recovery panels.
5. Preserve current busy, consent, stale-action and typed-error behavior.

UI-3 styles existing F4/F5 plan, command, cycle-cap and acceptance surfaces.
Recovery-required and other F6-only surfaces are contract-frozen after PR #25
and F6-0, then either added to a UI-3 follow-up or UI-5. Do not invent recovery
markup before the F6 route contract exists.

Exit evidence:

- Existing run, command, review and cycle jsdom/E2E tests remain green.
- Approval and consent actions are keyboard and screen-reader operable.
- Ambiguous or failed actions remain visibly blocked, not success-shaped.

### UI-4: Metrics and retention

1. Design metric summary cards and responsive tables.
2. Style filters and known/unknown/mixed-currency information.
3. Style retention inventory, previews and confirmation actions.
4. Keep unresolved recovery records visually distinct from deletable history.

Exit evidence:

- Metrics and retention component tests remain green.
- Destructive action language remains explicit.
- Narrow and high-zoom layouts remain operable.

### UI-5: Visual QA and release

1. Run automated accessibility checks on primary states.
2. Run Playwright desktop, tablet and mobile viewport tests.
3. Test long strings, long plans, missing data and offline/disconnected states.
4. Capture final screenshots and pin the evidence to the PR.
5. Confirm no remote assets, font requests or secret leakage.

Exit evidence:

- Three representative viewport matrices.
- Automated WCAG 2.2 AA checks use `@axe-core/playwright` in CI if it is
  adopted; serious, critical and direct-accessibility-rule failures block the
  merge. Any other axe result requires an explicit rationale and follow-up.
- Verify 320 CSS px reflow and the 400% zoom equivalent (1280 px viewport at
  400% zoom), with no loss of control, text or single-column overlap.
- Verify text contrast, visible `:focus-visible`, keyboard-only operation,
  labels, names and non-color status cues on primary states.
- Capture pinned Playwright screenshots for desktop, 768 px and 390 px widths;
  use an explicit pixel/diff threshold agreed in UI-0 and retain platform
  limitations rather than claiming a cross-OS pixel match.
- Primary keyboard flows pass.
- Automated accessibility test suite pass.
- Full client test suite, coverage gate and build pass.

## Testing plan

Do not remove behavior tests while replacing markup and styles.

Required additions:

- Visual foundation: token and responsive CSS smoke assertions.
- Component tests for login, shell, board, run, metrics and retention states.
- Playwright tests for the full signed-in shell at desktop and mobile widths.
- Playwright tests for sign-out, board navigation, run approval and retry states.
- Keyboard-only tests for navigation, dialogs/confirmations and primary actions.
- Add `@axe-core/playwright` in UI-0 and run automated WCAG 2.2 AA checks on
  login, board, run, metrics and retention states. A missing dependency or
  skipped primary-state suite blocks the UI merge.
- Reflow tests at 320 CSS px and 1280 px at 400% zoom-equivalent viewport width.
- Screenshot comparison only for the explicitly pinned baseline, not every route.
- Long-content, missing-provider, unavailable capability and recovery-state cases.

Existing tests must continue to use stable `data-testid` values and accessibility
semantics. If markup changes require test updates, the behavior or security
assertion must become stricter or more explicit, never weaker.

## Acceptance criteria

The UI implementation is complete only when:

- The app no longer looks like an unstyled HTML document.
- The signed-in shell and every existing screen share one design system.
- Desktop and narrow layouts are usable and visually intentional.
- State, loading, error, recovery and disabled controls are distinguishable
  without relying on color alone.
- Keyboard focus, labels and screen-reader names are correct.
- Existing mutations preserve idempotency, stale-version and CSRF behavior.
- No remote asset or internet dependency is introduced.
- Unit/component/E2E tests remain green.
- Coverage is at least 90% lines and 90% branches globally and for each
  first-party production module/package; the UI slice reports actual source
  instrumentation and per-module results through `npm run test:coverage`.
- `scripts/check-coverage.mjs` remains an enforced merge gate with no production
  CSS or UI module excluded merely to meet the threshold.
- Independent review identifies no unresolved high-severity visual or
  accessibility issue.
- Final evidence includes screenshots and viewport/accessibility verification.

## Delivery slices

Recommended separate PR-sized slices:

| Slice | Scope                                        | Prerequisites                  |
| ----- | -------------------------------------------- | ------------------------------ |
| UI-0  | Baseline, visual contract and token design   | No implementation prerequisite |
| UI-1  | App shell, login and shared CSS components   | UI-0                           |
| UI-2  | Board/project/card experience                | UI-1                           |
| UI-3  | Runs/approval/recovery experience            | UI-1                           |
| UI-4  | Metrics/retention experience                 | UI-1                           |
| UI-5  | Visual/accessibility QA and release evidence | UI-1 through UI-4              |

UI-2 and UI-3 may proceed in separate branches only after ownership and
shared-CSS boundaries are agreed. UI-4 can follow UI-1 independently.

## Dependencies and sequencing

Run the UI work immediately rather than waiting for all F6/M1/M2 backlog work:

1. UI-0 and UI-1.
2. UI-2 and UI-3 in separate PRs.
3. UI-4.
4. UI-5.
5. Rebase the polished shell with later F6/M1/M2 surfaces and rerun visual QA.

If a UI slice uncovers a server behavior gap, link it to the owning F4/F5/F6
work rather than hiding it with client-only assumptions or success-shaped UI.

## Backlog integration

Track implementation by adding an unchecked UI milestone item after M0 or in
the active product backlog, and update it only after a merged PR and evidence.
Completed UI slices must move their task logs to `docs/dev/done/`, while this
plan remains in the active development location.
