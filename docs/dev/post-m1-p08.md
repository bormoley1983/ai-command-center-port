# Post-M1 P08 — D3a text history and drafts

Scope: D3a only. No D3b queued input, D3c attachments, P04 review UI,
P06 application, or scheduler changes.

## Delivered

- Migration 78 (`src/server/db/migrations-conversation.ts`): append-only
  `conversation_entries` sequenced per card, deduplicated by
  `(card_id, client_intent)`; `conversation_drafts` unique per
  user/project/card/composer purpose with an optimistic revision.
- Store (`src/server/conversation/store.ts`): paged history (default 50,
  max 100, `beforeSeq` anchor preserved), exactly-once append by client
  intent, revision-checked draft save with 409 conflict, draft discard.
  A card/project mismatch returns one generic 404 without leaking
  another project's contents. Viewing never writes.
- Routes (`src/server/routes/conversation.ts`, session + CSRF guarded):
  `GET/POST /api/v1/cards/:cardId/history` (POST requires an
  `idempotency-key` used as the client intent) and
  `GET/PUT/DELETE /api/v1/cards/:cardId/drafts/:purpose`.
- Client (`src/client/conversation-api.ts`,
  `src/client/ConversationPanel.tsx`): restores the durable draft on
  project/card switch, autosaves after a 500 ms pause, shows
  Saving/Saved/Unsaved/Changed elsewhere, and renders history as plain
  text (React escaping — no raw HTML/Markdown injection from stored
  bodies). "Jump to latest" reloads history without touching draft text.

## Limitations

- `ConversationPanel` is mounted in the Board card-detail view
  (`src/client/Board.tsx`), keyed by the card's project/card ids, so
  switching projects or cards restores that card's durable draft.
- Provider/agent turns are recorded through the same append endpoint;
  no provider wiring is claimed in this slice.
- Full CI gate (clean install, lint, typecheck, format, build,
  coverage, distribution smoke, browser jobs) is run by the developer
  and recorded in the review request / handoff; browser jobs are not
  exercised for this server-first slice beyond the existing suite.
