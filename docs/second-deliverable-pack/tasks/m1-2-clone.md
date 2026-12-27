# M1-2 — Git clone onboarding

**Depends on.** F1 authentication, F2 canonical project registration, F4 managed process and workspace capabilities, and F6 recoverable operations. **Outcome.** The user can clone an approved HTTPS or SSH remote into a vacant local destination and open it as a project, with visible recovery if interrupted.

## Contract

- Accept remote, destination and an optional branch via an authenticated, CSRF-protected mutation with idempotency. Reject credentials embedded in the URL, unapproved transports or rewrites, arbitrary Git arguments and overlapping or reserved destinations. Use host-approved Git and trusted host authentication configuration. Keep host credential helper and SSH behavior within the documented trust policy. Suppress interactive service prompts, unneeded hooks/filters and recursive submodules. Return an actionable message if credentials must first be configured outside the app.
- Track `requested → reserved → cloning → verified → publishing → publishing complete → registered` with failed, cancelled and reconciliation-required outcomes. Reserve by canonical destination identity, verify containing directory and use private staging on the same volume. Record intent before launch and again before publishing. At publication, enforce a verified no-replacement operation. Keep the reservation until registration completes or reconciliation identifies the disposition.
- Verify clone result, selected branch when supplied, actual repository identity and no unexpected destination changes. Reuse F2 registration. A crash after publication but before registration resumes registration only when ownership and published identity match. An uncertain path pauses. Cancel active work through managed launch ownership, and remove only positively identified owned staging.
- Render progress phases with bounded sanitized diagnostics. Never show secrets or full credential-bearing remotes. Distinguish Git unavailable, auth required, invalid remote/branch, destination conflict and reconciliation-required states.

## Acceptance

| ID     | Observable result                                                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-2.1 | Disposable HTTPS and SSH remotes clone successfully and open as normal M0 projects (M1-A03).                                                                      |
| M1-2.2 | URL/auth/transport rejection occurs before launch. Duplicate submission has one result. Concurrent destination creation is preserved.                             |
| M1-2.3 | Restart during clone and around publish/registration yields one registered project or a documented pause. No duplicate clone or existing-path replacement occurs. |
| M1-2.4 | Cancelled or unsuccessful clones produce actionable redacted errors and preserve any path with uncertain ownership.                                               |

**Handoff.** Publish Git, credential and transport compatibility results plus a staged recovery demonstration. [Git clone documentation](https://git-scm.com/docs/git-clone)
