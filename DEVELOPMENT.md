# AI Command Center Port - Development Setup

This document describes how to set up the development environment for AI Command Center Port.

## Prerequisites

### Required Software

1. **Node.js 26.x LTS**
   - Download from [nodejs.org](https://nodejs.org/)
   - Verify: `node --version` should show `v26.x.x`
   - Windows: Use [nvm-windows](https://github.com/coreybutler/nvm-windows) for version management
   - Linux/macOS: Use [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm)

2. **npm 11.x or later**
   - Comes with Node.js 26.x
   - Verify: `npm --version` should show `11.x.x`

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

3. **Set up environment variables**
   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

4. **Verify setup**
   ```bash
   npm run lint
   npm run typecheck
   npm run test
   ```

## Development Workflow

### Running the Development Server

```bash
npm run dev
```

This starts:
- Backend API server on `http://localhost:3000`
- Frontend dev server on `http://localhost:5173` (with hot reload)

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

# E2E tests (requires build)
npm run test:e2e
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
│   ├── server/          # Backend API (Fastify)
│   │   ├── routes/      # API route handlers
│   │   ├── services/    # Business logic
│   │   ├── db/          # Database layer
│   │   └── index.ts     # Server entry point
│   ├── client/          # Frontend React app
│   │   ├── components/  # React components
│   │   ├── pages/       # Page components
│   │   ├── hooks/       # React hooks
│   │   └── main.tsx     # Client entry point
│   └── shared/          # Shared types and utilities
│       ├── types.ts     # TypeScript types
│       └── utils.ts     # Utility functions
├── tests/
│   ├── unit/            # Unit tests
│   ├── integration/     # Integration tests
│   └── e2e/             # End-to-end tests (Playwright)
├── docs/                # Documentation
│   ├── decisions/       # Architecture Decision Records
│   ├── first-deliverable-pack/  # M0 specifications
│   └── reference/       # Source analysis
└── .github/
    └── workflows/       # CI/CD pipelines
```

## Database

The application uses SQLite for local data storage.

### Development Database

- Location: `./data/dev.sqlite`
- Created automatically on first run
- Migrations run automatically on startup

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
# Windows (nvm-windows)
nvm install 26.13.1
nvm use 26.13.1

# Linux/macOS (nvm)
nvm install 26
nvm use 26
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
# Stop all running instances
# Delete lock file if it exists
rm ./data/dev.sqlite-shm
rm ./data/dev.sqlite-wal
```

## Getting Help

- Check [documentation](docs/) for specifications
- Review [backlog](docs/backlog.md) for planned work
- See [AGENTS.md](AGENTS.md) for contribution guidelines
- Open an issue for bugs or questions

## Development Notes

### Code Style

- TypeScript strict mode enabled
- ESLint for code quality
- Prettier for formatting
- Pre-commit hooks via Husky

### Testing Requirements

- 90% line coverage minimum
- 90% branch coverage minimum
- All tests must pass before merge
- E2E tests for critical paths

### Git Workflow

1. Create feature branch from `develop`
2. Make changes with tests
3. Ensure all checks pass
4. Create pull request to `develop`
5. Request review
6. Merge after approval

## Resources

- [Product Specification](docs/specification.md)
- [First Deliverable Pack](docs/first-deliverable-pack/README.md)
- [Architecture Decisions](docs/decisions/)
- [Contributing Guidelines](AGENTS.md)