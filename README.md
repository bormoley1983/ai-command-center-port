# AI Command Center Port

A cross-platform port of [AI Command Center](https://github.com/nvlab-pro/ai-command-center), a local-first board for coordinating coding agents. This repository is the implementation home for Windows, Linux, and macOS support and a local-model integration. The merged application includes local accounts, project and board management, and a LiteLLM planner. Workspace execution is in progress; see the [development status](docs/dev/status.md).

## Run the app

Install the pinned Node.js and npm versions, then from the repository root run:

```sh
npm ci
npm run account:setup
npm run launch
```

`.env` is optional; the documented defaults work without it. If `npm ci` reports blocked dependency install scripts, review them before approving. See the [user guide](docs/running.md#npm-install-script-approval) for details.

Open http://127.0.0.1:3000 and sign in. On Windows PowerShell, use `npm.cmd` in place of `npm` if script execution is disabled. For configuration, provider setup, troubleshooting, and the experimental Docker Compose flow, see the [user guide](docs/running.md).

## Start here

1. [Source and provenance](docs/source-analysis/source-reference.md) identifies the original project, reviewed revision, and documentation snapshot.
2. [Port map](docs/source-analysis/port-map.md) maps source components to proposed work and acceptance evidence.
3. [First deliverable pack](docs/first-deliverable-pack/README.md) defines the M0 implementation contracts, patch order and acceptance evidence. The [development backlog](docs/backlog.md) tracks M0 and subsequent milestones.
4. [Compatibility and verification](docs/compatibility.md) specifies the contract tests and security requirements.
5. [Architecture decisions](docs/decisions/0001-project-direction.md) records what is proposed and what remains undecided.
6. [Reference documentation](docs/reference/README.md) contains the source review, diagrams, data flows and port analysis.
7. [Development setup](docs/dev/development.md) covers the reproducible local environment, scripts and quality gates.

The reference documentation describes source revision `91cad1c8f82579df35cc81f33a08ed49f6217dbd`; it is a snapshot, not an assertion that the current source has not changed. The port recommendations and estimates are proposals, not implemented behavior. In a conflict, the compatibility and security requirements in this repository govern new implementation work.

## Relationship to the source

The original project remains independently usable. Preserve attribution and applicable Apache-2.0 notices when copying or adapting source. See [source and provenance](docs/source-analysis/source-reference.md) and [LICENSE](LICENSE). This repository is not represented as an official upstream project.

## Development status

The agreed direction is a Node.js/TypeScript service with a browser UI and a separately managed LiteLLM endpoint. F0-F5 are implemented and merged. F6-0 baseline and fixture work is in progress on open PR #25. Acceptance evidence remains open for M0 items tracked in the [backlog](docs/backlog.md). See the [development status](docs/dev/status.md), [product specification](docs/specification.md), and [backlog](docs/backlog.md).
