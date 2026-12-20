# ADR 0020 — F6-5 acceptance scope decision (browser E2E and paused-uncertain resolution)

- Status: **Accepted** — approved by Tech Lead t20@1797091194632 (decision receipt
  `7e71aa14-5b4d-4892-9560-f66ba39fd9cb`, type `ANSWER`, `decision: APPROVED`,
  at commit `1ce874f573b9b1491e21742b3549007b71cd595b`), under the run-owner delegation
  recorded in attempt-6 dispatch `8e29cbe9d0b849d99759f7999b88aff8`.
  Rationale (receipt detail): defer real-browser keyboard and narrow-width
  verification to M0-11; the 123 passing focused tests (including jsdom focus and
  activation checks) provide interim evidence only; keep paused partial, uncertain,
  and unverifiable operations investigation-only in this build; preserve reservations
  and unresolved evidence and continue refusing replay and overlapping work where
  evidence blocks it. The outstanding review finding stays open until the recorded
  decision is verified in a fresh exact-HEAD review.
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

## Authorization record

Approved by Tech Lead t20@1797091194632 via decision receipt
`7e71aa14-5b4d-4892-9560-f66ba39fd9cb` (separate from code-review references).
F6-5 may be reported complete against the criteria **as amended by this
accepted decision**; the deferred criteria above remain tracked for M0-11 and
for a future supported paused-uncertain resolution path.
