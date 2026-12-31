# R3 offline-operation rehearsal evidence

Source: `docs/post-m1-design/continuity.md` (R3 offline mode),
`docs/post-m1-design/delivery.md` (Rehearsal fixture).

## What R3 delivers in this slice

- **Offline gate** (`src/server/offline.ts`): `ACC_NETWORK_MODE=offline`
  (parsed fail-closed in `src/server/config.ts`) permits only loopback
  LiteLLM endpoints with operator-confirmed local aliases. Denials are
  typed 403s raised **before** any HTTP request in `callRole`
  (`src/server/provider/client.ts`, both role-resolved and
  target-alias paths) — a disabled network never triggers an external
  retry or silent fallback.
- **Both optional adapters off**: `selectProvider` /
  `selectProviderForTask` (`src/server/provider/cli/selection.ts`)
  deny external CLI providers in offline mode with reason `local-only`;
  LiteLLM remains permitted.
- **Explicit unavailable states**: `GET /api/v1/info` reports
  `networkMode` and `cloudFeatures` — remote clone, cloud assistance,
  cloud reviewer and transcription are `unavailable` with reasons
  offline, instead of degrading silently.
- **Local LiteLLM-only routing demonstrated** by the rehearsal
  fixture below.

## CI-runnable fixture

`scripts/r3-offline-rehearsal.ts` (also `npm run rehearsal:r3`) boots
the real server in offline mode against the deterministic in-process
LiteLLM fake and asserts:

1. an accepted local result through `callRole`;
2. cloud-alias denial with zero additional outbound requests;
3. remote-endpoint denial with zero additional outbound requests;
4. both CLI adapters denied, LiteLLM permitted;
5. `/api/v1/info` reports `offline` + all four cloud features
   `unavailable`.

Covered by `tests/integration/r3-offline-rehearsal.test.ts` (asserts
exactly one outbound request: the accepted local call).

## Operator-attested Windows offline run (physical interrupt)

The fixture proves the software gate. The physical rehearsal — real
Windows candidate, networking interrupted at the host, both optional
adapters off, local LiteLLM model served locally, board + plan +
question/command decisions + local reviewer + restart — is an operator
attestation, recorded here when performed:

| Field                          | Value                             |
| ------------------------------ | --------------------------------- |
| Host / OS                      | _pending operator attestation_    |
| Commit SHA                     | _pending_                         |
| Network interrupt method       | _pending (e.g. adapter disabled)_ |
| LiteLLM endpoint (local)       | _pending_                         |
| Accepted local result observed | _pending_                         |
| Unintended fallback observed   | _pending (must be none)_          |
| Operator / date                | _pending_                         |

Until this table is filled, the physical-interrupt rehearsal is
**open** and this slice must not be claimed complete on that point.
The CI-runnable fixture above is the executable substitute for the
software behaviour; it does not replace the attestation.

## Out of scope (unchanged)

D6a archive/restore UI, M2 S5 accounting, R4 release matrix.
