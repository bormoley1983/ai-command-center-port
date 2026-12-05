# Compatibility and verification

Compatibility is a goal to prove, not a guarantee. Keep tests and fixture provenance in the port repository as features are implemented. Compare with the [pinned source](source-reference.md), and record intentional deviations.

## Data

Test representative source workspace databases, including schema version, persisted enum values, relationships, history, archive/FTS and migration. Create a consistent snapshot with the SQLite online backup API, or stop writers and successfully checkpoint before copying. A live WAL can contain committed data; do not discard it. Preserve the original and exercise rollback. Do not commit real workspaces, personal data, access tokens, pairing secrets or private keys.

## API and relay

Capture route, method, request, response, error, authentication and pairing behavior from the pinned implementation. Test the existing PWA and Android client against the port, not just isolated JSON shapes. Test relay handshakes, framing, device approval/revocation and encryption with cross-implementation vectors and a real relay. Record versioned deviations before changing a contract.

## Execution and security

Test task lifecycle, queued and concurrent runs, cancellation, approvals, recovery and merge conflicts. Test path traversal, symlinks, unexpected tool calls, malformed outputs and permission denial. Staging, approval prompts and Windows Job Objects do not themselves sandbox arbitrary code or network access. WSL2 is not sufficient by itself; configure and verify isolation. When containment is unavailable, disable unrestricted execution or explicitly limit the product to a safe, enforced tool set. Define trust boundaries and test them for each platform before enabling write tasks.

## Local models

Exercise streaming, tool calling, malformed JSON, context limits, cancellation and unavailable endpoints for each supported runtime/model. Treat quota reporting and token usage as optional. Bound tool iterations and resource use. Never silently send a local-only request to a cloud provider.

## Release gate

CI should run applicable automated tests on each supported OS. Release candidates require real client interoperability, migration on a disposable copy, platform containment tests, packaging checks and a documented limitations list. Link results to the relevant backlog items.
