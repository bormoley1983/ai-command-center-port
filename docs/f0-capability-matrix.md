# F0 Capability Matrix

This document satisfies the F0 exit evidence: "Document any unproven
filesystem/command capabilities and leave those capabilities disabled."

## How capabilities are determined

`src/server/capabilities/index.ts` exposes eight probes (canonical
identity, hardlinks, symlinks, case sensitivity, reparse/junction
detection, process spawn, detached termination, git). Every probe returns a
definitive status — `supported`, `unsupported` or `unproven` — and never
throws. The policy is fail-closed:

- A capability is available to dependent features **only** when a probe
  reports `supported` (`report.isSupported(id)`).
- `unsupported` and `unproven` both mean **disabled**.
- `facts` carry structured findings (e.g. `caseSensitive`) for features
  that need more than a boolean.

The probe suite (`tests/unit/capabilities.test.ts`) runs on every CI
platform and asserts the fail-closed contract, including platform-faked
branches, so a regression cannot silently enable an unproven capability.

No F0 feature consumes the probes yet (the server exposes no
capability-dependent behavior), so "leave disabled" is currently satisfied
trivially; F1+ consumers MUST gate on `isSupported()` before enabling
anything.

## Matrix

Captured 2026-12-05 on the development machine (Windows 11 x64, Node
26.12.1) by running `runCapabilityProbes()`.

| Capability                     | Windows x64 (captured)                    | Linux (glibc)                                       | macOS                                               | Meaning when not `supported`         |
| ------------------------------ | ----------------------------------------- | --------------------------------------------------- | --------------------------------------------------- | ------------------------------------ |
| `fs.canonical-identity`        | supported                                 | probed in CI; value not captured                    | probed in CI; value not captured                    | path-identity protections disabled   |
| `fs.hardlinks`                 | supported                                 | probed in CI; value not captured                    | probed in CI; value not captured                    | hardlink-based protections disabled  |
| `fs.symlinks`                  | **unsupported** (creation refused, EPERM) | probed in CI; value not captured                    | probed in CI; value not captured                    | link-aware protections stay disabled |
| `fs.case-sensitivity`          | supported (fact: `caseSensitive=false`)   | probed in CI; value not captured                    | probed in CI; value not captured                    | case-collision handling conservative |
| `fs.reparse-detection`         | supported (junction detected)             | not applicable (probe reports unsupported on POSIX) | not applicable (probe reports unsupported on POSIX) | reparse-point handling disabled      |
| `process.spawn`                | supported                                 | probed in CI; value not captured                    | probed in CI; value not captured                    | worker spawning disabled             |
| `process.detached-termination` | supported                                 | probed in CI; value not captured                    | probed in CI; value not captured                    | detached cleanup disabled            |
| `tool.git`                     | supported (git 2.53.0.windows.3)          | probed in CI; value not captured                    | probed in CI; value not captured                    | Git features disabled                |

### Why Linux/macOS values are not captured here

The probe contract (definitive status, fail-closed) is asserted by the test
suite on every push in CI for all three platforms, but the captured VALUES
are not recorded in this document: the Linux capture requires a Docker
daemon (unavailable on the dev machine at capture time) and no macOS host
is available. To capture: run `runCapabilityProbes()` on the host (any
ESM runner, e.g. `npx tsx`) and paste the report, or read it from the
`/api` capability report once F1 wires the probe endpoint into the server.

## Documented unproven capabilities

1. **`fs.symlinks` on Windows** — symlink creation is refused with EPERM
   without Developer Mode or elevated rights. The probe reports
   `unsupported`, and link-aware protections stay disabled. This is the
   expected Windows non-admin behavior, not a defect.
2. **`fs.reparse-detection` on POSIX** — junctions/reparse points are a
   Windows filesystem concept; the probe reports `unsupported`
   (not applicable) on Linux/macOS by design.

## Updating this document

Re-capture the matrix whenever a platform, Node major version, or probe set
changes, and when F1 adds the first capability-consuming feature (the
consumer must then record which capabilities it gates on). Keep the
fail-closed rule in `src/server/capabilities/index.ts` as the source of
truth for semantics.
