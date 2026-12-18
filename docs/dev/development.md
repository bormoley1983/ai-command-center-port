# AI Command Center Port - Development Setup

This document describes the development environment. For first-run, account, runtime and LiteLLM configuration, see the [user guide](../running.md).

## Prerequisites

### Required Software

1. **Node.js 26 (pinned: `.nvmrc`)**
   - The repo pins the exact version in `.nvmrc` (currently `26.12.1`); CI
     reads the same file via `node-version-file`
   - Windows: use [nvm-windows](https://github.com/coreybutler/nvm-windows)
   - Linux/macOS: use [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm)
   - Verify: `node --version` should match `.nvmrc`

2. **npm 11.20.0 (exact — enforced)**
   - The npm bundled with Node.js 26.12.1 (the `.nvmrc` pin); CI runs
     that exact npm and logs node/npm versions per job (toolchain
     evidence in the job summary)
   - Enforced: `package.json` `engines.npm: "11.20.0"` + `.npmrc`
     `engine-strict=true` — `npm ci`/`npm install` fail on any other npm
   - Direct dependencies are exact-pinned in `package.json` per the plan's
     F0 requirement ("Pin Node, package manager and dependency
     versions"); transitive dependencies are pinned by
     `package-lock.json` — always install with `npm ci`

3. **Git**
   - Download from [git-scm.com](https://git-scm.com/)
   - Verify: `git --version`

### Optional Software

- **Playwright browsers** (for E2E tests): `npx playwright install`
- **SQLite browser** (for debugging): [DB Browser for SQLite](https://sqlitebrowser.org/)

## Initial Setup

1. **Clone the repository**

   ```bash
   git clone https://github.com/bormoley1983/ai-command-center-port.git
   cd ai-command-center-port
   ```

2. **Install dependencies**

   ```bash
   npm ci
   ```

   If npm reports blocked dependency install scripts, review the [install-script guidance](../running.md#npm-install-script-approval) before approving anything.

3. **Set up environment variables (optional)**

   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

   `npm run dev` and `npm run start` load `.env` when it exists (Node's
   `--env-file-if-exists`); documented defaults apply when it does not.

4. **Verify setup**
   ```bash
   npm run lint
   npm run typecheck
   npm run test
   npm run build && npm run smoke:dist
   ```

## Development Workflow

### Running the Development Server

Two supported workflows:

**Single server (production-like, same-origin):**

```bash
npm run build   # once after client changes
npm run dev     # API + built client on http://localhost:3000
```

When a build exists, the server serves `dist/client` from the same origin
as the API — no CORS, no proxy.

**Two terminals (client hot reload):**

```bash
npm run dev         # terminal 1: API on http://localhost:3000
npm run dev:client  # terminal 2: Vite dev server on http://localhost:5173
```

The Vite dev server proxies `/api` to the backend documented host and
port: `HOST`/`PORT` from your environment or `.env` (defaults
`127.0.0.1:3000`, matching `src/server/config.ts`) — a custom backend
port in `.env` is followed, not ignored (see `vite.config.ts`,
`devProxyTarget`).

`npm run start` runs the compiled server (`dist/server`) the way production
does. Static discovery only accepts VERIFIED build output (an `index.html`
referencing `/assets/` plus an `assets/` directory), so a source tree can
never be mistaken for a build; `ACC_CLIENT_DIR` can point at an explicit
build directory and fails loudly when it does not contain verified build
output.

### Building for Production

```bash
npm run build
```

Outputs to `dist/`:

- `dist/server/` - Backend API
- `dist/client/` - Frontend static assets

### Running Tests

```bash
# Unit and integration tests
npm run test

# Watch mode
npm run test:watch

# With coverage
npm run test:coverage

# E2E tests (builds the client and runs the compiled server via
# `npm start`; requires Playwright browsers)
npm run test:e2e

# Compiled-server smoke test (requires build)
npm run smoke:dist
```

### Code Quality

```bash
# Check formatting
npm run format:check

# Fix formatting
npm run format

# Run linter
npm run lint

# Type check
npm run typecheck
```

## Project Structure

```
ai-command-center-port/
├── src/
│   ├── server/
│   │   ├── routes/          # /health + /api/v1 route plugins
│   │   ├── db/              # node:sqlite layer + migration runner
│   │   ├── capabilities/    # fail-closed capability probes
│   │   ├── config.ts        # Zod-validated env config + production guards
│   │   ├── errors.ts        # typed error envelope (sendError)
│   │   ├── loopback.ts      # Host-header parsing + loopback allowlist
│   │   ├── logger.ts        # shared Pino config (redaction paths)
│   │   ├── static-assets.ts # same-origin client serving + SPA fallback
│   │   ├── version.ts       # single-source app version (drift-tested)
│   │   └── index.ts         # server entry (createServer + main guard)
│   ├── client/              # React shell (built by Vite)
│   └── shared/              # shared types (server/client contract)
├── scripts/
│   ├── check-coverage.mjs   # per-module coverage gate
│   └── smoke-dist.mjs       # compiled-server smoke test
├── tests/
│   ├── unit/                # unit tests
│   ├── integration/         # sqlite, crash recovery, security, assets
│   ├── fixtures/            # synthetic harness + child-process fixtures
│   └── e2e/                 # Playwright end-to-end smoke
├── docs/                    # documentation, ADRs, first-deliverable pack
└── .github/workflows/       # CI (3-platform matrix)
```

The tree above is a partial guide to the bootstrap layout; account, board and provider layers were added in F1-F3. See [development status](status.md) for current milestone status.

## Database

The application uses SQLite (built-in `node:sqlite`, see ADR 0003) for local
data storage.

### Runtime storage

The server opens and migrates the configured database at startup. The account
commands use the same `DB_PATH`; the default is `./data/dev.sqlite`. See the
[user guide](../running.md) before changing the path.

### Database Commands

```bash
# View database schema
sqlite3 ./data/dev.sqlite ".schema"

# Open database in browser (if installed)
sqlitebrowser ./data/dev.sqlite
```

## Troubleshooting

### Node.js Version Issues

If you see "Unsupported Node.js version":

```bash
# Linux/macOS (nvm): both commands read .nvmrc
nvm install
nvm use

# Windows (nvm-windows): pass the version from .nvmrc
nvm install 26.12.1
nvm use 26.12.1
```

### Permission Errors (Windows)

If you get "Permission denied" errors:

- Run terminal as Administrator
- Or use nvm-windows to install Node.js in user directory
- Check antivirus isn't blocking node.exe

### Playwright Browser Issues

If E2E tests fail:

```bash
# Reinstall browsers
npx playwright install --force

# Install system dependencies (Linux)
npx playwright install-deps
```

### Database Lock Errors

If you see "database is locked":

```bash
# 1. Stop all running instances — the usual cause is a second process
#    (or a stale server) holding the write lock.
#
# 2. Do NOT delete the -wal/-shm files while the database may hold
#    committed data: a live WAL can contain transactions that were
#    committed but not yet checkpointed, and deleting it loses them.
#
# 3. After stopping the processes, let SQLite checkpoint and clean up
#    the sidecars by opening and closing the database once:
sqlite3 ./data/dev.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"
#
# 4. Verify the database before trusting or replacing it:
sqlite3 ./data/dev.sqlite "PRAGMA integrity_check;"
#
# 5. If the database is corrupt or lost, restore from a backup — the
#    restore path validates the backup (integrity + schema metadata)
#    before replacing anything, keeps the original until the
#    replacement is verified, and rolls back on failure.
```

## Getting Help

- Check [documentation](..) for specifications
- Review [backlog](../backlog.md) for planned work
- See [AGENTS.md](../../AGENTS.md) for contribution guidelines
- Open an issue for bugs or questions

## Development Notes

### Code Style

- TypeScript strict mode enabled
- ESLint for code quality — zero-warning gate (`--max-warnings 0`),
  covers src, tests, scripts and root config files
- Prettier for formatting (`npm run format` / `npm run format:check`)
- Pre-commit hooks via Husky + lint-staged (`.husky/pre-commit` runs
  eslint --fix + prettier on staged files)

### Testing Requirements

- 90% lines/branches/functions/statements, global and per first-party
  module (vitest thresholds + `scripts/check-coverage.mjs`; run
  `npm run test:coverage`)
- All tests must pass before merge; E2E smoke covers critical paths
- CI additionally gates: build, compiled-server smoke (`npm run
smoke:dist`) and production dependency audit (`npm audit --omit=dev`)

### CI checks

Pull requests targeting `develop` or `main` and direct pushes to those branches
run both workflows. Open a draft PR for hosted checks on a task branch. Each
workflow cancels older runs for the same PR or integration branch.

`CI Fast` runs formatting, lint, type checking and the Ubuntu Chromium
dev-sign-in smoke test. The Ubuntu test and coverage job also reports
independently in `CI`. Check these job results while platform runners are
queued. The full `CI` workflow remains part of pre-merge verification and runs
coverage, built-app browser tests and capability probes on Windows, Linux and
macOS, plus container smoke, coverage-gate verification and backup interchange.
Windows and macOS also run the dev-sign-in smoke test.

### Git Workflow

1. Create feature branch from `develop`
2. Make changes with tests
3. Ensure all checks pass
4. Create pull request to `develop`
5. Request review
6. Merge after approval

## Resources

- [Product Specification](../specification.md)
- [First Deliverable Pack](../first-deliverable-pack/README.md)
- [Architecture Decisions](../decisions)
- [Contributing Guidelines](../../AGENTS.md)
