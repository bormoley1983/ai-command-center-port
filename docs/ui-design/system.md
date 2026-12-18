# Design system specification

Status: proposed starting values, not yet contrast-certified or implemented.
Use semantic tokens rather than raw values in components. Typography uses the
local stack `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
code uses `ui-monospace, Consolas, monospace`. No remote fonts or runtime assets.

## Foundations

| Semantic token | Proposed value | Use                                        |
| -------------- | -------------- | ------------------------------------------ |
| canvas         | `#101116`      | app background                             |
| surface        | `#191B23`      | primary panels                             |
| surface-raised | `#222530`      | nested panels, menus                       |
| border         | `#454A5A`      | boundaries and separators                  |
| text           | `#F2F3F8`      | primary content                            |
| text-muted     | `#B8BECD`      | secondary content, not disabled text       |
| accent         | `#BBA9FF`      | active selection, links and focus          |
| accent-fill    | `#7055D8`      | primary button; verify foreground contrast |
| success        | `#75D9AB`      | accepted/healthy label and icon            |
| warning        | `#F1C46B`      | pending/paused label and icon              |
| danger         | `#FF9B9E`      | failure/destructive label and icon         |
| focus          | `#D3C7FF`      | visible focus outline                      |

Color is never the only indicator. Measure each actual foreground/background
pair: ordinary text at least 4.5:1, large text 3:1, and essential controls and
state/focus indicators 3:1 against adjacent colors. Adjust tokens rather than
claiming compliance from this table. Hover, selected and disabled states need
distinguishable boundaries and text; disabled controls also need an explanation
where useful. Non-text contrast is measured against the actual adjacent surface.

Spacing scale: 4, 8, 12, 16, 24, 32, 48 px. Use 16 px panel padding on narrow
screens and 24 px on desktop; 8–12 px between related controls. Radius: 6 px
controls, 10 px panels, 999 px badges. Borders are 1 px; shadow is optional,
subtle and never the sole boundary. Type: 12/16 caption, 14/20 body, 16/24
emphasized body, 20/28 section, 28/36 page title; use relative CSS units so
browser text scaling works. Numeric metrics and identifiers use tabular digits.
Body text and user content wrap; long paths and commands preserve legibility
and have a localized scroll region if wrapping would alter meaning.

Motion: 120–180 ms for nonessential color/opacity changes, no decorative motion.
Respect `prefers-reduced-motion` and remove nonessential transitions. Focus:
2 px visible outline with 2 px offset, tested against all adjacent surfaces.
Do not remove native focus without an equivalent. Controls target 44 px where
practical and at minimum satisfy WCAG 2.2 target-size rules and exceptions.

## Atomic inventory and contracts

| Primitive                 | Variants / states                                                        | Contract                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Button                    | primary, secondary, quiet, danger; default, hover, focus, disabled, busy | Native button; verb label; one dominant action per region; busy disables duplicate submission without hiding status. |
| Link                      | default, hover, focus                                                    | Native link for navigation; distinguish from body text beyond color.                                                 |
| Input / textarea / select | default, focus, invalid, disabled                                        | Persistent visible label, associated help/error, clear invalid text; no placeholder-only labels.                     |
| Checkbox                  | unchecked, checked, disabled, focus                                      | Native control; full label clickable; consent text explains consequence.                                             |
| Badge                     | neutral, active, success, warning, danger                                | Text plus icon/shape; reflects server state, never an inferred success.                                              |
| Alert / status            | info, warning, error, success                                            | Text and icon; alert for actionable errors, polite status for routine updates; avoid repeated polling announcements. |
| Panel                     | default, raised, attention                                               | Heading and content; attention panel adds text and border/icon, never color alone.                                   |
| Field group               | label, help, control, error                                              | Reading and focus order matches visual order; validation retains entered data.                                       |
| Empty / loading           | initial, filtered, loading                                               | State the condition and available next step; no fake zero or success.                                                |
| Table / data list         | desktop table, narrow stacked records                                    | Keep headers associated and all values available; no clipped action or hidden meaning.                               |

Composition patterns: **page header** (title, optional context, primary action),
**section** (heading, description, content), **decision panel** (what, scope,
consequence, distinct actions, feedback), **record card** (title, status,
metadata, action), and **confirmation group** (scope, irreversible effect,
confirm/cancel). Prefer existing inline confirmation when it already works;
any new modal requires focus containment, Escape behavior when appropriate and
focus restoration. An approval is not the same visual action as a deletion.

## Layout and behavior

At >= 1024 CSS px use a bounded workspace (maximum 1440 px including padding)
and a two-pane run view only if each pane remains readable. From 768–1023 px
collapse secondary columns or stack; below 768 px use one column, wrapping shell
navigation and actions, preserving reading order. At 320 px no page-level
horizontal overflow; code and data tables may have explicitly labelled local
scroll regions. These are design breakpoints, not device classifications.

Server data remains authoritative: do not imply completion during a request,
hide a stale conflict, invent online status, or enable a blocked action. Show
pending, failed, unknown and retry states accurately. Keep source text, test IDs,
form semantics, CSRF and idempotency contracts unless a reviewed change calls
for stricter behavior. A status label must be truthful even when disconnected.
