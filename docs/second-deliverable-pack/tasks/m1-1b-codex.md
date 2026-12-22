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

## Implementation (this iteration)

- **Pinned version:** Codex app-server `0.179.0` (`PINNED_CODEX_VERSION` in `src/server/provider/cli/codex.ts`). Any other reported version probes as `incompatible-version` with an actionable reason.
- **Transport:** stdio JSONL app-server (`codex app-server`) through `src/server/provider/cli/codex-transport.ts`; the scripted transport drives deterministic replay tests without a process or network.
- **Probe:** `initialize` handshake → `configRequirements/read` (read-only sandbox permitted) → `config/read` (effective sandbox not `danger-full-access`) → `account/read` (installed authentication confirmed). Failures map to distinct probe states (`missing-installation`, `incompatible-version`, `unverified-authentication`, `authentication-failure`) with detail.
- **Restrictions enforced:** `thread/start` and `turn/start` use `sandbox: "read-only"`, `approvalPolicy: "on-request"`, and `sandboxPolicy: { type: "readOnly" }`. Native `item/commandExecution/requestApproval` (shell), `item/fileChange/requestApproval` (write) and `item/permissions/requestApproval` (permission expansion) are recorded in the approval ledger before replying and then declined/emptied without prompting; unknown server requests are rejected with `-32601`. Frame size (default 1 MiB) and type are validated; malformed/oversized/unknown frames are diagnostics only. Terminality requires `turn/completed` and process exit to agree (`classifyFinish`); disagreement settles `uncertain` for reconciliation. Cancellation uses `turn/interrupt`. Native thread/session IDs are history links only.
- **Fixtures:** sanitized scripted-frame suites in `tests/unit/codex-frames.test.ts`, `tests/unit/codex-transport.test.ts`, `tests/unit/codex-adapter.test.ts` (interleaved deltas, duplicate request IDs, malformed/unknown frames, terminal failure, interruption) and the shared M1-1a contract suite in `tests/unit/codex-contract-suite.test.ts`. The Windows smoke (`tests/integration/codex-windows-smoke.test.ts`) is skipped unless `CODEX_SMOKE_BINARY` points at a trusted, authenticated installation.
- **Unsupported modes:** write-capable profiles, shell-capable sandboxes, dynamic tools, elicitation/user-input prompts, unpinned app-server versions, and resume of terminal/ambiguous/superseded turns are unsupported and fail closed. The role enables only after a `ready-read-only` probe.
