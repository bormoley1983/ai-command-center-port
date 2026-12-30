# D7a–D7b — text shortcuts (saved replies) and appearance preferences

Base: `b396ef7` (P08 D3c #49). Branch: `feat/d7a-d7b-shortcuts-appearance`.

## What was delivered

- Migration 84: `saved_replies` (per account, case-insensitive unique name),
  `profile_preferences` (per account), `project_appearance` (per project).
- Session- and CSRF-guarded `/api/v1/preferences/*` routes.
  Saved replies: create/update/delete, duplicate-name correction (409 with
  a "choose a different label" message), and a preview endpoint that only
  computes the inserted draft text at the cursor and reports
  `authorizes: false` plus the destination — it never sends a message.
  Replies are scoped by account username on every query.
- Profile: display name, bounded portrait (PNG/JPEG/WebP data URL,
  1 byte–256 KiB), language (English first release, unknown packs fall
  back to English), accessible color choices validated by WCAG contrast
  (>= 4.5:1 for text/canvas), reduced motion, and Restore default.
  Portrait updates bump only `portrait_version`; other profile fields
  and historical role evidence are untouched.
- Project appearance: theme tokens (`default`/`dark`/`light`/
  `high-contrast`) validated for contrast, Restore default.
- Client: Preferences view in the signed-in shell with saved-replies
  editing, optional button label, cursor insertion with undo stack,
  draft preview, identity preview using initials (independent of
  imagery), theme-token preview, and release version from
  `/api/v1/preferences/profile`. Reduced-motion and forced-colors
  media queries in `tokens.css`.
- Out of scope (per dispatch): D4, voice/language execution, scheduler,
  teams, release packaging. Language support is display/fallback only.

## Verification

See the review request / `result.json` for the developer-run commands
and counts. Targeted tests: `tests/unit/preferences.test.ts`,
`tests/integration/preference-routes.test.ts`.
