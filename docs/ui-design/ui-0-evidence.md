# UI-0 browser baseline evidence

Status: awaiting independent review and design decisions. Baseline source: origin/develop at 4930876. The harness renders the real React client with fixed API responses adapted from the existing Board, Runs and Retention component fixtures.

Run `npm run test:ui` with the lockfile's Chromium revision installed. CI retains PNGs and axe JSON in the UI baseline artifact. The local environment used Windows Chromium headless, device scale 1, en-US, UTC, reduced motion, and 900 CSS px height. The separate browser suite leaves real-server behavior checks to the existing E2E suites.

| Surface   | Browser checkpoints                         | Behavior evidence to retain                                                                                                |
| --------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Session   | first-run-panel, login-form                 | client auth tests cover session probe, retry, duplicate submission, CSRF and logout                                        |
| Shell     | api-status, view-metrics, view-board        | shell keeps Board mounted across navigation, with selection and drafts retained                                            |
| Board     | registration-panel, project-select, card-11 | board tests cover project registration, reconnect, same-key retries and late project/card responses                        |
| Card      | card-detail, back-to-board, runs-panel      | Board tests cover lifecycle, attempts, busy and stale revision handling                                                    |
| Runs      | run-21, run-detail                          | run and review tests cover plans, questions, command grants and execution, cycle consent, typed errors and stale decisions |
| Metrics   | metrics-empty, metrics-filters              | metrics tests cover filters, partial and unknown values and out-of-order loads                                             |
| Retention | retention-mode in selected Board            | retention tests cover preview scope, excluded records, explicit confirmation and retry                                     |

The capture covers first run, login, empty registration, populated Board with retention, card detail, draft run detail and empty Metrics. The baseline has no document-level horizontal overflow for these fixtures at 1440, 768, 390 or 320 CSS px. Axe WCAG 2.2 AA tags reported color contrast violations on registration, Board, card and run at all four widths. The report preserves affected targets per viewport. This initial audit reports current failures. Styled slices must gate corrected states and cover loading, errors, busy/retry, retention confirmation, populated metrics, approvals, long content, keyboard flow, actual browser zoom and reduced-motion behavior.

## Design validation

Computed contrast ratios for the proposed graphite and violet samples:

| Pair                                              | Ratio  | Outcome                            |
| ------------------------------------------------- | ------ | ---------------------------------- |
| Primary text on violet fill                       | 4.76:1 | Pass for ordinary text             |
| Muted text on raised surface                      | 8.21:1 | Pass for ordinary text             |
| Focus on violet fill                              | 3.36:1 | Pass for non-text indicator        |
| Subtle border on raised surface                   | 1.73:1 | Decorative separator only          |
| Proposed control border #70788F on raised surface | 3.47:1 | Candidate for essential boundaries |

CI uses the digest-pinned Playwright 1.65.2 Noble image on Ubuntu 24.04 to fix Chromium and its installed fonts. It captures twice and compares decoded pixels with zero color tolerance and a limit of 40 differing pixels per image. Two Windows runs produced 36 byte-identical PNGs each. In pinned Linux runs, pairs of registration captures showed up to 36 differing pixels along the left edges of native controls, even after waiting for the API status to settle. A subsequent Windows run found a two-pixel difference on the card view. Linux confirmation of the revised comparison and a checked-in Linux reference remain pending. The checked-in Windows screenshots preserve the original pre-styling evidence.

The styled worktree uses the graphite canvas, violet accent and the #70788F control border. The working density uses 1 rem interface text, 1.5 line height, 2.75 rem minimum control height and a 90 rem maximum shell width. These decisions are reflected in the styling branch and await owner approval alongside the Figma sketch.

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

The fixture suite also captures session loading and an unavailable session service at all four widths. The retry is activated with Enter and must reach the sign-in form. Every capture asserts document reflow. Set `UI_STRICT_AXE=1` when running this harness against the styled client to require zero findings under the configured axe WCAG tags and capture populated Metrics with mixed currency and unknown usage. The Windows Chromium run passed all four viewport tests in both modes.

The failed test jobs on PRs #29 and #30 reached coverage enforcement after passing all 108 test files. The coverage verification's injected fixtures failed as expected, and the follow-up without fixtures still failed on repository coverage. An isolated Windows host run of origin/develop at 4930876 reproduced all 15 per-file violations with 2,245 passing tests and one skip. The cancelled #29 macOS browser job had no available log. The #30 macOS test, browser and capability jobs were cancelled before reporting any steps. GitHub had no submitted reviews or PR comments for either draft when checked. Review findings and independent verification are still pending.

With the added regression cases and simplified fail-closed mutation capability, the UI-0 Windows host run passed 2,260 tests with one skip and reached 97.41% lines and 93.54% branches. Three per-file branch violations remain in routes/runs (87.06%), worker/correction-handoff (86.28%) and workspace/snapshot (85.92%). The compiled-server suite passed all 81 browser tests across Chromium, Firefox and WebKit.

The Windows host coverage run with the shared regression cases passed
2,273 tests with one skip. All 141 production modules met the 90% line
and branch thresholds, with 97.64% line and 94.10% branch coverage
overall. A subsequent Ubuntu and macOS run exposed an additional
command-resolution branch gap. Both branches add a regression test for
a bare command when PATH is unset.
