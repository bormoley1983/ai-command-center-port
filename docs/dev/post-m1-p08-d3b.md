# P08 D3b — queued input

Durable queued follow-ups on top of D3a history/drafts (migration 79,
`conversation_queued_messages`). `POST /api/v1/cards/:cardId/messages`
(idempotency-key) appends one ordered record per card; replay returns the
original record. `GET .../messages` lists only the actor's pending
(queued/claimed/uncertain) items for that project+card, so switching
projects/reconnecting neither resends nor drops items and never discloses
another project's queue. `POST .../messages/:id/withdraw` succeeds only
from `queued` (serialized with claim under the write transaction).
`claim-next` takes the oldest queued item; `deliver` appends exactly one
history entry (guarded by `history_entry_id` / `queued:<id>` intent) and
marks it delivered; `uncertain`/`reclaim` model disconnect-during-dispatch
reconciliation without duplicates. Enqueue with a draft purpose/revision
clears the draft only when body and revision match exactly, preserving
newer text. Answers to specific questions remain on the existing question
routes — a queued message never answers one. No D3c attachments, D4, P06
or scheduler changes.

## Verification

- `npx vitest run tests/integration/conversation-queue.test.ts` — 5 passed.
- Full gate results recorded in the review request for the final SHA.
