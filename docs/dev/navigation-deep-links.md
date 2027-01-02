# Navigation / URLs for S09–S17 (Task 10)

Implementation: `src/client/navigation.ts`, wired into `SignedInShell.tsx` (shell views) and `Board.tsx` (project/card deep links).

## Deep-link format

Query string is the primary carrier:

```
?view=card&projectId=3&cardId=7&runId=11&scroll=120&focus=card-detail
```

- `view`: `board | card | metrics | provider | operations | preferences`
- `projectId`, `cardId`, `runId`: positive integers only.
- `scroll`: non-negative integer (window scroll offset).
- `focus`: a `[A-Za-z0-9_-]+` `data-testid` to focus on restore.

Navigation pushes a History entry; Back/Forward (`popstate`) restores the view, scroll offset, and keyboard focus. Direct loads parse the URL on first mount (a URL-specified view wins over the persisted last-safe screen).

## Hash fallback

If the query string is empty, the same encoding after `#` is used (`#view=operations&projectId=3`). Query takes precedence when both are present. This covers hosts that strip query strings.

## URL privacy

Allowlist only. Never in the URL: goal text, folder/root paths, or credentials/secrets (`goal`, `path`, `root`, `folder`, `password`, `token`, `secret`, `credential*`, `api_key*`, `session`, `cookie`, `auth` — and any key containing `goal`/`password`/`token`/`secret`). Such parameters are dropped at parse and never emitted at encode. Server state remains authoritative; deep links only select ids/views, and mutations keep their existing CSRF / revision / consent / idempotency guards.

## Verification

- Unit: `tests/unit/navigation.test.ts` (encode/round-trip, hash fallback, privacy, invalid values).
- Browser: `tests/e2e/deep-links.spec.ts` — Back restores view + focus with axe at 1440/768/390/320, direct query load, hash fallback, privacy.
