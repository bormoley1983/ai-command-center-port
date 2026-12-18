# First-run styling evidence

The local-account setup state adopts the S01 graphite canvas, violet
brand text, and centered panel from the screen sheets. Shared color,
type and radius tokens live in src/client/styles/tokens.css. The
setup command and session probe retain their existing contracts.

The browser regression checks the region name, visible setup command,
design colors and document reflow at 320 CSS px. Independent review
is pending. The rest of UI-1 and subsequent slices remain open.

## Workspace styling pass

This pass applies the same design to every current view in the existing
shell. The implementation follows the design sheets in this order:

1. Share the palette, typography, control states and focus treatment across
   the app. Use the first-run panel dimensions for sign-in and session errors.
2. Style navigation, connection feedback, project registration, Board cards,
   and card details. Keep the Board mounted across navigation.
3. Style runs, selected run detail, plan revisions, command decisions and
   cycle-cap consent. Use a two-column run layout where the viewport allows.
4. Style Metrics filters, totals and tables. Give wide tables a labelled,
   keyboard-focusable scroll region. Keep retention in the selected Board
   project and preserve the existing confirmation.
5. Re-run the browser stories and the UI-0 capture matrix, then submit the
   visual pass for independent review.

Metrics stacks project, run and flow-issue records below 64 rem. The
same cells and column headers remain in the accessibility tree at
narrow widths. The complete keyboard, screen-reader and browser-zoom
matrices remain open.

## Visual verification

Chromium captured seven states at 1440, 768, 390, and 320 CSS px. Each
state had zero document-level horizontal overflow and no findings under
the baseline axe WCAG tag set. The runs and metrics fixtures show a
draft run and empty metrics. Approval and retention mutation workflows
are exercised by the existing behavior tests.

- [Desktop Board and retention](evidence/styled/1440/board-with-retention.png)
- [Narrow sign-in](evidence/styled/390/login.png)
- [320 px Metrics](evidence/styled/320/metrics.png)
- [320 px axe results](evidence/styled/320/accessibility.json)

Build, lint, and typecheck passed. The coverage run passed 2,245 tests
with one skip. Global coverage was 97.31% lines and 93.20% branches.
The existing per-file gate still reported 15 violations. After moving
the retention panel below the card controls, all 58 targeted Board
and retention unit tests passed.

The Windows compiled-server suite passed all 84 tests across Chromium,
Firefox and WebKit with no retries, including the populated Metrics
scenario at 320 CSS px. It checked column headers, stacked cells and
reflow for long resolution evidence. The prior Firefox sign-in timeout
did not recur. All 23 Metrics Dashboard unit tests passed.

Chromium's browser zoom control was set to 200% and 400% in an
isolated Windows profile. The first-run setup command remained visible
and the document matched the viewport width at 712 and 356 CSS px.
The strict Chromium axe harness also passed at 1440, 768, 390 and 320
CSS px, including the mixed-currency Metrics fixture and the session
loading and retry states.

The Windows host coverage run with the shared regression cases passed
2,273 tests with one skip. All 141 production modules met the 90% line
and branch thresholds, with 97.64% line and 94.11% branch coverage
overall. A subsequent Ubuntu and macOS run exposed an additional
command-resolution branch gap. Both branches add a regression test for
a bare command when PATH is unset.

The [Figma project file](https://www.figma.com/design/ZVDfz5ckQdLc9vFE6bK1Fz)
contains editable 1440 px and 390 px frames for setup, sign-in, session
loading and failure, project registration, Board with retention, card
detail, run detail and empty Metrics. The Figma account's Starter plan
tool limit blocked the populated Metrics, command approval and retention
confirmation frames. The styled browser fixture rendered those three
states and passed strict axe and document reflow checks at 1440, 768,
390 and 320 CSS px.
