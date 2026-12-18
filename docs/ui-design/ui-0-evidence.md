# UI-0 browser baseline evidence

Status: awaiting independent review and design decisions. Baseline source: origin/develop at 4930876. The harness renders the real React client with fixed API responses adapted from the existing Board, Runs and Retention component fixtures.

Run `npm run test:ui` with the lockfile's Chromium revision installed. CI retains PNGs and axe JSON in the UI baseline artifact. The local environment used Windows Chromium headless, device scale 1, en-US, UTC, reduced motion, and 900 CSS px height. The separate browser suite leaves real-server behavior checks to the existing E2E suites.

| Surface | Browser checkpoints | Behavior evidence to retain |
| --- | --- | --- |
| Session | first-run-panel, login-form | client auth tests cover session probe, retry, duplicate submission, CSRF and logout |
| Shell | api-status, view-metrics, view-board | shell keeps Board mounted across navigation, with selection and drafts retained |
| Board | registration-panel, project-select, card-11 | board tests cover project registration, reconnect, same-key retries and late project/card responses |
| Card | card-detail, back-to-board, runs-panel | Board tests cover lifecycle, attempts, busy and stale revision handling |
| Runs | run-21, run-detail | run and review tests cover plans, questions, command grants and execution, cycle consent, typed errors and stale decisions |
| Metrics | metrics-empty, metrics-filters | metrics tests cover filters, partial and unknown values and out-of-order loads |
| Retention | retention-mode in selected Board | retention tests cover preview scope, excluded records, explicit confirmation and retry |

The capture covers first run, login, empty registration, populated Board with retention, card detail, draft run detail and empty Metrics. The baseline has no document-level horizontal overflow for these fixtures at 1440, 768, 390 or 320 CSS px. Axe WCAG 2.2 AA tags reported color contrast violations on registration, Board, card and run at all four widths. The report preserves affected targets per viewport. This initial audit reports current failures. Styled slices must gate corrected states and cover loading, errors, busy/retry, retention confirmation, populated metrics, approvals, long content, keyboard flow, actual browser zoom and reduced-motion behavior.

## Design validation

Computed contrast ratios for the proposed graphite and violet samples:

| Pair | Ratio | Outcome |
| --- | --- | --- |
| Primary text on violet fill | 4.76:1 | Pass for ordinary text |
| Muted text on raised surface | 8.21:1 | Pass for ordinary text |
| Focus on violet fill | 3.36:1 | Pass for non-text indicator |
| Subtle border on raised surface | 1.73:1 | Decorative separator only |
| Proposed control border #70788F on raised surface | 3.47:1 | Candidate for essential boundaries |

Proposed screenshot comparison uses one Linux Chromium environment with its browser and fonts pinned, initially zero differing pixels after verifying repeatability there. The current CI captures evidence on Ubuntu and local results on Windows. A pinned Linux image, repeatability run, visual comparison snapshots, and reviewer agreement remain pending. Also pending are owner approval of density and tokens, review of the Figma sketch, interactive-state captures and the strict accessibility gate.

## Captures and verification

- [1440 px axe findings](evidence/ui-0/1440/accessibility.json)
- [768 px axe findings](evidence/ui-0/768/accessibility.json)
- [390 px axe findings](evidence/ui-0/390/accessibility.json)
- [320 px axe findings](evidence/ui-0/320/accessibility.json)

Each directory also contains the seven corresponding PNGs. The Figma source is
[S03 / Board / desktop / populated](https://www.figma.com/design/ZVDfz5ckQdLc9vFE6bK1Fz?node-id=1-2),
a single 1440 × 1000 frame with desktop navigation and Board content. The
written shell and responsive behavior contracts govern implementation.

The browser baseline passed four Chromium tests. The production build
passed. Host coverage ran 108 passing files and 2,245 passing tests with
one skip. Global coverage was 97.31% lines and 93.20% branches. The
unchanged per-file coverage gate failed, including branch shortfalls in
LoginForm (87.50%), RetentionPanel (89.13%), RunsPanel (87.87%) and
board-polling (86.11%), plus server modules. The sandboxed run failed
two host process-group capability checks before it could report coverage.
The compiled server E2E suite passed all 81 tests across Chromium, Firefox and WebKit. Lint and TypeScript checks passed.
