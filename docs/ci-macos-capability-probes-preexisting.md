# CI: Capability probes (macos-latest) — pre-existing, not a PR #50 regression

Observed on PR #50 (`feat/d7a-d7b-shortcuts-appearance`, head
`dd9152df5cdd92ab1851b9535537cc9bb3ac4c36`, run 52731961225):

- The `Capability probes (macos-latest)` job was **cancelled after
  15m01s (10:34:45Z–10:49:46Z) with zero steps executed** — it never
  reached `npm run capabilities:report`. A job that never starts a
  step cannot be caused by the code under test; this is runner/job
  scheduling infra, not a capability-probe failure.
- The same job on `develop` (run 52719030912, head `b396ef70…`)
  succeeded in 24s, and the windows/ubuntu probe jobs on PR #50
  succeeded.
- The PR #50 diff touches no workflow, `package.json`, capability
  report code, or probe code (only D7a/D7b shortcuts/preferences
  files), so it cannot contribute to this failure.

No masking change was made (no timeout bump, no retry, no skip).
If it recurs, investigate runner availability / GitHub-hosted
macOS queue behaviour first, not the capability code.
