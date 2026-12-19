# ADR 0020 — F6-5 acceptance scope decision (browser E2E and paused-uncertain resolution)

- Status: **Proposed — awaiting maintainer approval** (not accepted; recorded so the
  outstanding items are explicit rather than silently claimed).
- Context: F6-5 review `f9f0b8ac-64b6-4eda-aa3a-c125ad7debf1` finding 3. The F6-5
  acceptance criteria require (a) keyboard/narrow-viewport verification and
  (b) a supported resolution path for paused uncertain operations. Current
  evidence is jsdom component + HTTP integration tests only (keyboard focus
  and activation of native controls are asserted; no real-browser layout or
  keyboard pass), and no supported resolution path for paused
  partial/uncertain/unverifiable operations exists in this build (see
  `docs/runbooks/operator-recovery.md`).

## Proposed decision

Accept F6-5 with these recorded limitations:

1. Browser keyboard/narrow-width verification is deferred to the M0-11
   sanitized Windows manual end-to-end run; until then, keyboard access is
   evidenced by jsdom focus/activation tests only.
2. Paused partial/uncertain/unverifiable operations remain read-only
   evidence with no supported resolution path; investigation is the only
   supported operator action for this class in this build.

## Required authorization

A maintainer must approve (or reject) this proposal. Until approved, F6-5
must not be reported as fully complete against the original acceptance
criteria on the strength of this document alone.
