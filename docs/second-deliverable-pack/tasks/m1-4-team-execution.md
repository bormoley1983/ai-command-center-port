# M1-4 — Team execution and scheduling

**Depends on.** Verified F4–F6 workspace, policy and recovery paths, the required parts of S1/S2/S5, and the shared integration checkpoint contract with M1-5. **Outcome.** A user-approved plan can run up to two independently scoped workers using LiteLLM and the verified M0 tools, with visible dependency and contention states.

## Plan and persistence

- Each immutable plan revision identifies the project, team attempt, tasks, assignments, task dependencies, proposed operations and paths, shared verification resources, verification steps, and effective policy references. Validate missing and duplicate task IDs, cycles, invalid scope and unsupported modes before approval. Bind the approval to the revision and graph digest. Changes outside the granted scope, route or authority require renewed approval.
- Persist team, child, attempt generation, consumed checkpoint, workspace ownership and reservation records. The team acquires the M0 project-wide reservation before creating writers. Nested reservations cover canonical file/ancestor sets and shared resources. Use one transactional take-or-wait operation with deterministic ordering to claim a slot and resources. An independent M0 writer cannot enter while the team owns the project.
- Persist child readiness as queued, waiting for dependency, waiting for resource, ready, starting, running, awaiting decision, candidate ready, failed, cancelled or reconciliation required. A launch claim and operation ID are durable before process or agent side effects. Coordinators and reviewers remain read-only without shell access. Intersect policy and capabilities at every gated action, including restart.

## Scheduling and recovery

- Start read-only scheduling first. Enable two bounded writers only when the OS and operation set pass capability tests. Use private worktrees or copies. A dependency is satisfied by an immutable integration checkpoint containing the predecessor contribution. For multiple dependencies, bind the child to a checkpoint including all required predecessors and record that revision. Child completion alone does not satisfy downstream readiness.
- Model the checkpoint interface with an input team ID and eligible child candidate IDs, and an output immutable checkpoint or blocked reason. Test M1-4 against a deterministic fake while M1-5 implements real composition. Prevent a worker from starting against a newer or different checkpoint after an approval or launch claim changes.
- Stop acquiring new work on cancellation. Reconcile active children and reserve any affected paths while ownership or outcome is uncertain. Queue known overlap, preserve deterministic tie-breaking and surface blocked dependencies. Release ownership only after known cleanup and the applicable integration/application handoff. Resume only from proven durable checkpoints.

## Acceptance

| ID     | Observable result                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-4.1 | Invalid graphs and unsupported authority fail before launch. Two disjoint writers run concurrently and an overlapping request or shared check waits (M1-A05). |
| M1-4.2 | A separate M0 writer cannot bypass the team's reservation. A dependent runs only after the recorded checkpoint includes its predecessors.                     |
| M1-4.3 | Concurrent ticks, cancellation and restart do not duplicate a child start. Unknown ownership holds resources and pauses (M1-A06).                             |
| M1-4.4 | Workers cannot widen scope or destination. Missing capability evidence leaves the mode unavailable.                                                           |

**Handoff.** Provide scheduler traces, process and filesystem evidence for enabled modes, and the checkpoint contract tests shared with M1-5. [M1 technical specification](../technical-specification.md)
