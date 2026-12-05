# First deliverable scope

This scope incorporates the [owner Q&A](first-deliverable-qa.md) and applies the [product specification](specification.md) to M0. The [technical specification](first-deliverable-pack/technical-specification.md) defines the implementation contracts. The [development plan](first-deliverable-pack/development-plan.md) defines F0–F6, verification and release gates. The [decision record](decisions/0002-first-deliverable.md) identifies the planned choices and validation still required.

## User outcome

Start the service on Windows, provision or reset a local account through a host command, and sign in to an authenticated loopback browser UI. Open an existing Git or non-Git project, create a card in its default area and select a model at one separately managed LiteLLM endpoint. Approve a coordinator plan, run one worker for analysis or proposed changes, inspect an independent read-only review, and accept or reject the result. CI runs on Windows, Linux and macOS from bootstrap.

## Required behavior

- Show effective access, role model, decisions, questions and observed checks. Any command requires explicit approval and runs in the proposal workspace. If required containment is missing, pause. An independently verified unrestricted command path requires separate opt-in and approval, with the risks and known effects shown to the user.
- Capture eligible live Git or non-Git files in the baseline. Keep proposal revisions immutable and bind review and acceptance to their digests. Changes to the original trigger a conflict flow, with agent-assisted resolution available and fresh review and acceptance before applying the updated proposal. Rejecting a proposal preserves history and applies no patch.
- Use one default LiteLLM model with optional role overrides. A separate reviewer invocation can use the same model. Keep fallback within configured routes and approved data-sharing policy. Bound review and extension cycles, pause after exhaustion, and record explicit acceptance of unresolved findings or failed checks. Local role invocations have no default runtime or usage quota.
- Preserve decisions, reports and histories across restart. Automatically resume replay-safe work and pause ambiguous side effects. Keep a concise project-root progress log and exclude it locally for Git projects. Provide task, project and cross-project metrics and a flow-issues report. Display missing usage or price as unknown and allow project retention and deletion.

## Subsequent milestones

CLI adapters, Git clone UI, parallel write teams, cloud-assistance presets, LAN HTTPS and public packages follow M0. Source workspace import, relay, existing PWA interoperability and wider localization stay on the later roadmap. The [backlog](backlog.md) tracks those milestones.
