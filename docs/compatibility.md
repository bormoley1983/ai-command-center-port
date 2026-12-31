# Compatibility and verification

Use the [M0 acceptance matrix](first-deliverable-pack/development-plan.md#acceptance-matrix) for the first deliverable. The source workspace, phone-client and relay contracts below apply when those later compatibility features are implemented. Keep tests and fixture provenance in the port repository. Compare with the [pinned source](source-analysis/source-reference.md) and record intentional deviations.

## Data

Test representative source workspace databases, including schema version, persisted enum values, relationships, history, archive/FTS and migration. Create a consistent snapshot with the SQLite online backup API, or stop writers and successfully checkpoint before copying. A live WAL can contain committed data; do not discard it. Preserve the original and exercise rollback. Do not commit real workspaces, personal data, access tokens, pairing secrets or private keys.

## API and relay

Capture route, method, request, response, error, authentication and pairing behavior from the pinned implementation. Test the existing PWA and Android client against the port, not just isolated JSON shapes. Test relay handshakes, framing, device approval/revocation and encryption with cross-implementation vectors and a real relay. Record versioned deviations before changing a contract.

## Execution and security

Test task lifecycle, queued and concurrent runs, cancellation, approvals, recovery and merge conflicts. Test path traversal, symlinks, unexpected tool calls, malformed outputs and permission denial. Staging, approval prompts and Windows Job Objects do not themselves sandbox arbitrary code or network access. WSL2 is not sufficient by itself; configure and verify isolation. If required containment is unavailable, make the affected action unavailable. Enable a separately verified unrestricted path only when the user explicitly opts in and specifically approves the command. Define trust boundaries and test them for each platform before enabling write tasks.

## Local models

Exercise streaming, tool calling, malformed JSON, context limits, cancellation and unavailable endpoints for each supported runtime/model. Treat quota reporting and token usage as optional. Bound tool payload sizes and review cycles. Local model roles have no default runtime or usage quota. Never silently send a local-only request to a cloud provider.

## Release gate

Run applicable CI on Windows, Linux and macOS. For M0, publish the evidence required by the development plan. Later releases that ship source-compatible clients, workspace migration or installers also require the corresponding interoperability, migration and packaging evidence.
