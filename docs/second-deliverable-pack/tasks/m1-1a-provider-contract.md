# M1-1a — Shared CLI provider contract

**Depends on.** F1 authenticated owner configuration, F3 provider and durable events, and verified F4/F6 process ownership and reconciliation. **Outcome.** Optional providers can be probed and selected for proven, policy-allowed read-only roles with common status and lifecycle behavior.

## Contract

- Resolve executables from trusted host configuration. The capability key includes provider, binary identity/version, OS and effective profile. Invalidate evidence on any relevant change. Report missing installation, incompatible version, unverified authentication, authentication failure and ready read-only status independently. Use supported installed authentication. Keep credentials out of settings, events, output and unrelated child environments.
- Implement the adapter boundary around probe, start, normalized events, cancel and any supported decision response or safe resume. Scope native event identities to invocation and session. Store host event sequence separately. Persist a provider approval request with its native correlation, active invocation, expected run revision and current policy before any reply. Duplicate input yields one host decision. A request outside the read-only scope is denied without offering escalation.
- Persist operation intent before managed launch. Apply bounded frames, buffered output and redaction. Distinguish recoverable transport interruption, known failure, cancellation and ambiguous effects. A known successful completion needs a supported terminal provider status and consistent local process evidence. Reconcile uncertain outcomes before retry.
- Show approved external destination and data disclosure in role assignment. A local-only task cannot use external CLIs. Provider selection is explicit, and any alternative must already be permitted by routing. Even read-only roles require enforcement of allowed reads, denied writes, shell denial and control of extra tools/configuration. An unavailable provider leaves LiteLLM and history usable.

## Acceptance

| ID      | Observable result                                                                                                                                                |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-1a.1 | Missing and incompatible adapters produce distinct UI/API states. The existing LiteLLM workflow passes with both CLIs missing (M1-A01, M1-A09).                  |
| M1-1a.2 | Duplicate/stale requests have no repeated decision effect. Unscoped writes or tools are denied, including with a nominally permissive provider profile (M1-A02). |
| M1-1a.3 | Cancel and restart fixtures distinguish stopped, running and uncertain children. Credentials and native raw output cannot escape redaction boundaries.           |
| M1-1a.4 | Changes in version, role, route or capability invalidate prior assumptions. A local-only task fails closed before any external launch.                           |

**Handoff.** Provide one reusable contract suite and a fake process/provider surface for both adapters. [M1 technical specification](../technical-specification.md)
