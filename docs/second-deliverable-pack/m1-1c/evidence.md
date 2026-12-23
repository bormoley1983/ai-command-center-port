# M1-1c evidence — Claude Code read-only adapter

## Host facts (trial)

- Host: Windows (win32), branch `feat/m1-1c-claude-adapter`.
- `claude` binary: **not installed** (`which claude` → not found, `claude --version` → command not found). Therefore the installed-auth Windows smoke (M1-1c.3) is **unavailable** — not fabricated. Auth/subscription state is modelled distinctly from binary availability in the probe.
- No installation trial was possible; permission/stream behaviour is implemented against the documented surface below with sanitized fixtures.

## Chosen interface

- Headless CLI: `claude -p <prompt> --output-format stream-json --verbose --include-partial-messages --permission-mode dontAsk --permission-prompts none --allowedTools Read,Grep,Glob --disallowedTools Edit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent`. Resume via `--resume <session_id>`.
- Alternative considered: Claude Agent SDK (programmatic). Not adopted: the CLI stream exposes `session_id`, `tool_use`/`tool_result` correlation and `permission_denials`, so request correlation is demonstrable from the documented surface. Revisit if the CLI cannot demonstrate correlation on an installed host.
- Pinned supported version: `2.1.302` (docs state Manual default from v2.1.302+; `dontAsk`/`--permission-prompts none` documented). Only this exact pin is `ready-read-only`; other versions → `incompatible-version`.
- Auth verification: probe reports installed/auth state without scraping or copying credentials; inaccessible auth → `authentication-failure`, unauthenticated or unprovable permission controls → `unverified-authentication`, missing binary → `missing-installation`.

## Stream mapping (sanitized fixtures)

- `system/init` → started (session_id, tools, plugins preserved); `stream_event` text deltas → output (dedup by uuid, split-safe); assistant `tool_use` → decision-request; `user` `tool_result` → output; `result` → terminal with usage/cost; disagreeing `subtype:"success"` + `is_error:true` → terminal `uncertain`; malformed/oversized frames dropped as diagnostics; stderr kept separate from machine output.

## Permission enforcement

- Enforced by CLI flags only, never prompt wording. Write/shell/extra tools/config overrides are denied by the shared `CliApprovalLedger`; duplicate permission requests produce one host decision.

## Unsupported / open

- Installed-auth Windows smoke (valid read-only result, denied writes/shell) — **unavailable** until a pinned, authenticated installation is present.
- Real spawn transport (process/tree management) not yet wired; adapter currently consumes scripted frames via the shared contract/fake surface. Other OS modes use the same fixture suite; no OS-specific installed smoke has run.
