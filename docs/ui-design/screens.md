# Screen and state sheets

Status: proposed; owner and independent review pending. Sizes and tokens refer
to [the design system](system.md). These sheets describe presentation of current
contracts; where a control or state is not implemented, it is not authorized by
the sheet. Refer to the source components and tests for precise behavior.

## S01 — Session, sign-in and first run

- **Entry/goal:** `App` and `LoginForm`; establish or restore the local session.
- **Layout:** a calm, centered authentication panel on the canvas, max 440 px;
  brand and concise context above a visible sign-in heading. Username and
  password have persistent labels; submit is the single primary action.
- **States:** session check shows a truthful loading status; first run explains
  no account exists and the current setup path; sign-in errors stay adjacent to
  the form; retryable connection/session errors include existing retry action.
  During submit show busy text and suppress duplicate requests. Never expose
  credentials or place them in URLs, screenshots or logs.
- **Responsive/accessibility:** panel fills available width with 16 px gutters;
  heading first, fields then submit in tab order; errors announced once and
  associated with the relevant field when applicable. Preserve password masking.
- **Acceptance/tests:** existing authentication and session tests, failed and
  pending sign-in, keyboard submission, first-run and retry at narrow width.

## S02 — Signed-in shell

- **Entry/goal:** `SignedInShell`; retain orientation, API state and account
  actions while switching Board and Metrics. Use a compact header with brand,
  view navigation, signed-in identity and sign-out; show API state in a clearly
  labelled status region. Main content follows the header.
- **States:** connecting, online including reported version, offline with the
  reported message; signing out, sign-out failure and active view. Do not
  represent API connectivity as a guarantee that providers or mutations work.
- **Responsive/accessibility:** nav wraps on small screens; native buttons expose
  selected state and focus; announce substantive connection changes politely.
  Keep Board mounted and preserve selected project/card and drafts across view
  switches. Hidden content is excluded from keyboard navigation.
- **Acceptance/tests:** existing view and sign-out hooks remain; verify navigation
  persistence, error recovery, status changes, keyboard and 320 px reflow.

## S03 — Projects and board

- **Entry/goal:** `Board` in Board view; select/register a project and inspect or
  create cards. Page header contains title and available project context; project
  registration is a labelled section with directory and optional name. Show
  strategy information where currently available, then the default area and its
  card worklist. New-card title and details form follows existing visibility rules.
- **Composition:** cards are semantic controls with title, lifecycle text and
  concise metadata. Grid uses available width; no kanban movement or extra area
  behavior is implied. Add project and new card actions are distinct and local
  to their respective sections.
- **States:** loading, no projects, empty area, registration/creation in progress,
  failed request, stale or disconnected data. Keep request-specific errors and
  retry controls with their sections; don't discard drafts on failure.
- **Responsive/accessibility:** cards go from multiple columns to a single list;
  long names and paths wrap. Preserve native project select and labelled fields.
- **Acceptance/tests:** project selection, registration, creation, failed/retry
  and stale-response behavior, project/card context, focus and mobile flows.

## S04 — Card detail and attempts

- **Entry/goal:** selected card within `Board`; understand its status, attempts
  and available lifecycle actions. Back control precedes the card heading;
  status and details lead into attempt history, current actions and runs.
  Maintain the current conditional ordering where needed for safety.
- **States:** selected card loading, no attempts, populated history, action busy,
  finish form, server error and unavailable/stale selection. Distinguish a
  completed attempt from an accepted run; never infer status from color.
- **Responsive/accessibility:** use a single reading column at narrow widths;
  wrap action groups; preserve labels and focus when views change. Announce the
  resulting status after server confirmation, not on click.
- **Acceptance/tests:** back, attempt and finish flows; no duplicate mutation;
  errors and server conflicts; run controls remain reachable.

## S05 — Runs, plans, review and consent

- **Entry/goal:** `RunsPanel` embedded in card detail; find a run, inspect the
  plan and decide among currently permitted actions. On roomy desktop place run
  list beside selected run detail; at narrower widths stack list then detail.
  Surface run ID, current status and goal, followed by plan revisions, role and
  read scope, review and relevant control panels. Preserve exact available
  controls and state-dependent ordering from the current contract.
- **States:** no runs, loading, creation, selected run, awaiting plan decision,
  review/correction, paused, cycle cap, pending question, terminal state, busy,
  conflict and error. Cycle-cap consent explains the consequence and retains
  the explicit checkbox; review/acceptance is bound to the server revision.
  Provider unavailable and unknown values are plainly labelled.
- **Responsive/accessibility:** list selections have clear accessible names;
  details and long plans wrap; action panels retain logical reading order and
  visible focus. Never infer success from an action click.
- **Acceptance/tests:** run create/select, approve/reject, question, consent,
  revision/stale conflict, server failure, duplicate prevention and keyboard
  tests; F6-only recovery controls await the actual route contract.

## S06 — Command approval and pending execution

- **Entry/goal:** `CommandApprovals` and `PendingExecution` in selected run;
  give the operator enough scope and consequence to make a deliberate decision.
  An attention panel identifies command, relevant scope and status; the existing
  approve and deny actions are visually distinct and labelled with verbs.
  Pending execution is its own state, not an approval success message.
- **States:** waiting for approval, busy, denied, approved/pending execution,
  failed or stale action, and execution result as reported by the server.
  Preserve any typed error and retry conditions; do not reveal secrets in sample
  commands or fixtures.
- **Responsive/accessibility:** command text is selectable and readable in a
  labelled scrollable region if required; actions wrap without changing order;
  focus is visible and errors are announced without interrupting repeatedly.
- **Acceptance/tests:** approve/deny, pending execution, disabled/busy, stale and
  failed actions, keyboard operation and truthful outcome messaging.

## S07 — Metrics and flow issues

- **Entry/goal:** `MetricsDashboard` via Metrics navigation; inspect global,
  project and task metrics and flow issues. Begin with heading and filters
  (project, from, to, model, outcome), Apply and Clear. Follow with global
  summary, project and run tables, then flow issues.
- **States:** loading, error, no data, no filtered matches, partial data,
  unknown usage/cost, multiple currency buckets and open/resolved issues.
  Never treat unknown as zero, sum incompatible currencies or conceal partial
  coverage; labels and counts remain visible.
- **Responsive/accessibility:** filters wrap in source order. Tables retain
  semantic headers; use labelled local horizontal scrolling or accessible stacked
  records, preserving every field and row relationship on small screens.
- **Acceptance/tests:** apply/clear, empty/filtered-empty, unknown and mixed
  currency, partial data, issues, keyboard and narrow table access.

## S08 — Retention and deletion

- **Entry/goal:** `RetentionPanel` within the selected-project Board; inspect retention mode,
  preview eligible history and deliberately confirm deletion. Show scope,
  affected counts and excluded categories/reasons before the destructive action.
  Keep cleanup status and attempts visible below the decision region.
- **States:** settings loading/error, preview busy/error/empty/populated,
  confirmation, deletion busy, actual outcome, cleanup pending/error. The
  confirmation explicitly says protected run rows and required evidence survive,
  while eligible child records of protected runs can be deleted. In-progress
  history and unresolved operation/recovery evidence remain protected according
  to the current contract. Show actual deleted counts, not a guessed result.
- **Responsive/accessibility:** inline confirmation remains grouped and labelled;
  confirm and cancel are distinct, keyboard reachable, and remain adjacent to
  the consequence text. No color-only destructive cue.
- **Acceptance/tests:** preview scope/exclusions, cancel, confirm, failure,
  protected rows versus eligible children, actual counts and cleanup status.

## Shared acceptance for all sheets

Apply the state, contrast, focus, responsive and evidence matrix in
[delivery.md](delivery.md); preserve existing IDs and behavior, including
polling, concurrency and security contracts. Validate designs with sanitized
fixtures, keyboard and screen reader; do not mark a surface complete based only
on a mockup or a screenshot. Future windows use [the template](screen-template.md).
