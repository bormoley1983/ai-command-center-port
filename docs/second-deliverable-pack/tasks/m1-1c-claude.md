# M1-1c — Claude Code read-only adapter

**Depends on.** M1-1a. **Outcome.** A supported local Claude Code installation can perform the same read-only role through its verified streaming and permission surface. Availability is independent of Codex.

## Work

1. Trial the documented CLI stream and permission controls on a pinned installed version. Compare an alternative documented programmatic transport if the CLI cannot demonstrate access or request correlation. Record the chosen interface and verify installed authentication without scraping or copying credentials. Keep subscription and authentication states distinct from binary availability.
2. Map initialization, message deltas, tool requests, observed results, usage and terminal status into the shared records. Buffer split messages, deduplicate equivalent deliveries and distinguish machine output from diagnostics. Preserve the session identity used for reconciliation.
3. Verify that role configuration enforces allowed reads and denies writes, shell, permission bypass and unexpected plugins or tools. Treat unsupported permission handling as a capability failure when the restriction cannot be proven. Do not rely on a prompt asserting read-only behavior.
4. Test cancellation, abnormal exit, missing terminal events and restored history. Retry only from the host's verified safe checkpoint. Surface inaccessible auth and unsupported modes without changing other provider choices.

## Acceptance

- **M1-1c.1** Installed and unauthenticated, unsupported version, and denied mode each produce distinct status while LiteLLM works.
- **M1-1c.2** Split or malformed frames, a duplicate permission request and disagreeing terminal signals produce deterministic host outcomes without duplicate tool authority.
- **M1-1c.3** A Windows installed-auth smoke run proves a valid read-only result and denied writes and shell. Run equivalent checks for other advertised OS modes.

**Handoff.** Record native stream/permission evidence, supported versions, OS facts and unsupported behavior. [Claude Code programmatic usage](https://code.claude.com/docs/en/headless) · [Pinned upstream CLI adapter](https://github.com/nvlab-pro/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Agents.swift#L50)
