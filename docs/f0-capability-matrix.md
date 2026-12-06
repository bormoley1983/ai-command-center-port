# F0 Capability Matrix

This document satisfies the F0 exit evidence: "Document any unproven
filesystem/command capabilities and leave those capabilities disabled."

## How capabilities are determined

`src/server/capabilities/index.ts` exposes nine probes (canonical
identity, hardlinks, symlinks, case sensitivity, reparse/junction
detection, process spawn, ordinary termination, detached termination,
git). Every probe returns a definitive status — `supported`,
`unsupported` or `unproven` — and never throws. The policy is
fail-closed:

- A capability is available to dependent features **only** when a probe
  reports `supported` (`report.isSupported(id)`).
- `unsupported` and `unproven` both mean **disabled**.
- `facts` carry structured findings (e.g. `caseSensitive`,
  `linkCountVerified`, `launchedDetached`) for features that need more
  than a boolean. A missing fact means "unknown" — treat as fail-closed.

### Scoping (F0 review item 8)

Filesystem results are scoped: every fs probe records the directory it
exercised (`probedIn`) and accepts an explicit probe directory
(`runCapabilityProbes({ probeDir })` or a per-probe `{ dir }`). The temp
dir used by default can differ from a workspace in filesystem and
directory settings — a result is only evidence for the directory/volume
it was probed in. Consumers working with a workspace MUST re-probe with
`probeDir` set to the workspace directory before enabling anything.

### Fact gating for consumers (F0 review item 8)

`isSupported()` is necessary but not sufficient. Consumers MUST gate on
the specific facts their feature relies on:

| Capability                     | Fact a consumer must check                                  | Why                                                                         |
| ------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| `fs.canonical-identity`        | `facts.aliasResolutionVerified === true`                    | alias (symlink/junction) resolution, not plain realpath                     |
| `fs.hardlinks`                 | `facts.inodeShared` AND `facts.linkCountVerified`           | multiply-linked file detection needs a working nlink                        |
| `fs.case-sensitivity`          | `facts.caseSensitive` present                               | arbitrary lookup errors yield `unproven`, never a guessed fact              |
| `fs.reparse-detection`         | `facts.junctionCreated && facts.junctionDetected`           | only the junction behavior is verified; other reparse types are NOT covered |
| `process.termination`          | `facts.launchedDetached === false` AND `facts.exitVerified` | ordinary child termination                                                  |
| `process.detached-termination` | `facts.launchedDetached === true` AND `facts.exitVerified`  | detached child termination on every OS                                      |

### Unmocked CI publication (F0 review item 8)

`npm run capabilities:report` runs the real probes with no mocks and
prints the report as JSON (`--out=<file>` to write, `--dir=<path>` to
scope fs probes). The CI job **Capability probes** runs it on Windows,
Linux and macOS on every push/PR and publishes each report as the
artifact `capability-report-<os>` plus the job summary. This matrix must
be reconciled against those per-platform reports whenever they change.

The probe suite (`tests/unit/capabilities.test.ts`) runs on every CI
platform and asserts the fail-closed contract, including platform-faked
branches, so a regression cannot silently enable an unproven capability.

No F0 feature consumes the probes yet (the server exposes no
capability-dependent behavior), so "leave disabled" is currently satisfied
trivially; F1+ consumers MUST gate per the fact table above before
enabling anything.

## Matrix

Captured 2026-12-06 on the development machine (Windows 11 x64, Node
26.12.1) by running `runCapabilityProbes()` via
`npm run capabilities:report`.

| Capability                     | Windows x64 (captured)                    | Linux (glibc)                                       | macOS                                               | Meaning when not `supported`         |
| ------------------------------ | ----------------------------------------- | --------------------------------------------------- | --------------------------------------------------- | ------------------------------------ |
| `fs.canonical-identity`        | supported (junction alias verified)       | probed in CI; value not captured                    | probed in CI; value not captured                    | path-identity protections disabled   |
| `fs.hardlinks`                 | supported (inode + nlink=2 verified)      | probed in CI; value not captured                    | probed in CI; value not captured                    | hardlink-based protections disabled  |
| `fs.symlinks`                  | **unsupported** (creation refused, EPERM) | probed in CI; value not captured                    | probed in CI; value not captured                    | link-aware protections stay disabled |
| `fs.case-sensitivity`          | supported (fact: `caseSensitive=false`)   | probed in CI; value not captured                    | probed in CI; value not captured                    | case-collision handling conservative |
| `fs.reparse-detection`         | supported (junction created + detected)   | not applicable (probe reports unsupported on POSIX) | not applicable (probe reports unsupported on POSIX) | reparse-point handling disabled      |
| `process.spawn`                | supported                                 | probed in CI; value not captured                    | probed in CI; value not captured                    | worker spawning disabled             |
| `process.termination`          | supported (exit verified: SIGKILL)        | probed in CI; value not captured                    | probed in CI; value not captured                    | ordinary child cleanup disabled      |
| `process.detached-termination` | supported (exit verified: SIGKILL)        | probed in CI; value not captured                    | probed in CI; value not captured                    | detached cleanup disabled            |
| `tool.git`                     | supported (git 2.53.0.windows.3)          | probed in CI; value not captured                    | probed in CI; value not captured                    | Git features disabled                |

### Why Linux/macOS values are not captured here

The probe contract (definitive status, fail-closed) is asserted by the test
suite on every push in CI for all three platforms, and the unmocked
`capabilities:report` job publishes the actual per-OS reports as CI
artifacts — but this document only captures the dev-machine (Windows)
values: the Linux capture requires a Docker daemon (unavailable on the dev
machine at capture time) and no macOS host is available. To capture: run
`npm run capabilities:report` on the host (add `--dir=<workspace>` to
scope fs probes to a specific volume), or read the
`capability-report-<os>` artifact / job summary of any CI run.

## Documented unproven capabilities

1. **`fs.symlinks` on Windows** — symlink creation is refused with EPERM
   without Developer Mode or elevated rights. The probe reports
   `unsupported`, and link-aware protections stay disabled. This is the
   expected Windows non-admin behavior, not a defect. (Canonical
   identity still verifies alias resolution via the privilege-free
   directory-junction fallback.)
2. **`fs.reparse-detection` on POSIX** — junctions/reparse points are a
   Windows filesystem concept; the probe reports `unsupported`
   (not applicable) on Linux/macOS by design.
3. **Reparse coverage is junction-only** — the Windows probe verifies one
   concrete behavior: a directory junction (the symlink `'junction'`
   type) is created and detected via lstat. It does NOT establish
   detection of every reparse point type (cloud placeholders, mounts,
   ...); consumers needing broader coverage must probe those types
   explicitly before relying on them.
4. **Process-tree containment is NOT probed** — both termination probes
   kill the probe child itself. Killing a whole process tree/group is
   left to the separately verified F4 adapter (F0 review item 9).

## Updating this document

Re-capture the matrix whenever a platform, Node major version, or probe set
changes, and when F1 adds the first capability-consuming feature (the
consumer must then record which capabilities and facts it gates on).
Reconcile against the `capability-report-<os>` CI artifacts. Keep the
fail-closed rule in `src/server/capabilities/index.ts` as the source of
truth for semantics.
