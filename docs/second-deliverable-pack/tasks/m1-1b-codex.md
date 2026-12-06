# M1-1b — Codex read-only adapter

**Depends on.** M1-1a. **Outcome.** A supported local Codex installation can perform an approved, externally routed read-only role with observable lifecycle and no write or shell authority.

## Work

1. Trial the documented app-server transport at a pinned version. Probe handshake/version and available access controls. Verify effective access after setup. Use supported installed authentication, with a clear unavailable state when the authentication or required profile cannot be confirmed.
2. Map thread, turn, streamed messages, requests and final turn outcomes to the common adapter records. Keep native correlation intact when responses and notifications interleave. Validate size/type and keep diagnostic output separate. A terminal notification and process exit must agree, or produce an interrupted/failed result pending reconciliation.
3. Enforce read-only filesystem and permitted tool scope in the supported configuration. Verify rejection of shell, writes, permission expansion and unapproved project or user configuration effects before enabling the role. Relay only decisions allowed by host policy, and deny out-of-scope requests without prompting.
4. Use the managed process surface for cancellation and restart reconciliation. A native session ID can help link history. It grants no authority to resume a terminal, ambiguous or superseded turn.

## Acceptance

- **M1-1b.1** Handshake failure or unsupported effective policy keeps the adapter unavailable with an actionable reason.
- **M1-1b.2** Sanitized replay covers interleaved events, duplicate request IDs, malformed/unknown frames, terminal failure and interruption.
- **M1-1b.3** A Windows smoke run with installed authentication produces one approved read-only result and demonstrates denial of writes and shell. Cover all advertised OS modes with corresponding evidence.

**Handoff.** Record versions, configured restrictions, fixtures and unsupported modes. [Codex app-server documentation](https://developers.openai.com/codex/app-server) · [Pinned upstream adapter](https://github.com/nvlab-pro/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/CodexAppServer.swift)
