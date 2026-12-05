# Local agent workspace

This directory is ignored by Git and is for local development coordination only. Do not store secrets or unsanitized conversations. The product specification and decisions belong in tracked project documentation.

- `logs/`: concise task logs, commands, outcomes and verification evidence.
- `sessions/`: handoff summaries with goal, decisions, current state, next steps and risks.
- `coordination/`: active ownership, shared resources, dependencies and integration order for parallel tasks; update atomically or under a lock.
- `reviews/`: independent-review notes, findings, fixes and verification status.

Before any parallel task, agree write ownership and shared-file handling. Review the combined changes and rerun integration checks. Delete stale or sensitive material promptly.
