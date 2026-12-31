# Running and configuring AI Command Center

The app runs on your computer and listens only on loopback. The current release supports a local account, project board, and LiteLLM-backed planning and plan approval. Execution, independent review, and other later milestones are not complete; see the [backlog](backlog.md). LiteLLM is optional for browsing the board and must be installed and run separately for model-backed planning.

## First run

1. Install the Node.js version in `.nvmrc` and npm 11.20.0. Check `node --version` and `npm --version`; installation is strict about the npm version. See [development setup](dev/development.md) for installation links. In PowerShell, use `npm.cmd` instead of `npm` throughout if the execution policy blocks `npm.ps1`.
2. Open a terminal in the repository root and run `npm ci`.
3. Optionally copy `.env.example` to `.env` and edit it before setting up the account. For example, use `Copy-Item .env.example .env` in PowerShell or `cp .env.example .env` in a Unix shell. The defaults work without a file. Keep `.env` private and never commit it.
4. Run `npm run account:setup` in an interactive terminal. Follow the prompts; password entry is hidden. This creates the account in the configured database. Use `npm run account:reset` to change its password later; this invalidates existing sessions without deleting project data. Both commands must use the same `DB_PATH` and configuration as the server.
5. Run `npm run launch`. This builds the server and client, then starts the server. Open http://127.0.0.1:3000, or the address matching your configured host and port, and sign in. Keep the terminal open; press Ctrl+C to stop.

### npm install-script approval

`npm ci` may warn about dependency install scripts not covered by the `allowScripts` list. This is separate from `npm audit`: a clean vulnerability report does not mean install scripts have been approved. Inspect the package and script with `npm install-scripts ls`; approve only scripts you trust with `npm install-scripts approve <pkg>` (this records the approval in `package.json`). For example, esbuild's `postinstall` installs its platform-specific binary, which is needed for builds. Check that the reported version is expected before approving it. Use `npm install-scripts deny <pkg>` to deny a package's scripts.

For subsequent starts, `npm start` runs the last build. Run `npm run launch` again after code changes to rebuild first. For development with server reload, use `npm run build` once and `npm run dev`; the built client must be rebuilt after client changes. Alternatively run `npm run dev` and `npm run dev:client` in separate terminals and open http://localhost:5173 for client hot reload. See [development setup](dev/development.md) for tests and other commands.

## Runtime settings

`npm run launch`, `npm start`, `npm run dev`, and the account commands load `.env` from the repository root if present. Process environment variables take precedence; empty values use the defaults. Restart the server after changes.

| Variable              | Default                                  | Purpose                                                                                                                                                                                                                          |
| --------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`            | `development`                            | `development`, `test`, or `production`. Production requires a non-default session secret.                                                                                                                                        |
| `HOST`                | `127.0.0.1`                              | Loopback host only; LAN binding is not supported.                                                                                                                                                                                |
| `PORT`                | `3000`                                   | Server port, 1–65535.                                                                                                                                                                                                            |
| `LOG_LEVEL`           | `info`                                   | `debug`, `info`, `warn`, or `error`.                                                                                                                                                                                             |
| `SESSION_SECRET`      | Development-only value in `.env.example` | At least 32 characters; use a unique random value for production. Generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and store it privately. Changing it can invalidate sessions. |
| `DB_PATH`             | `./data/dev.sqlite`                      | SQLite database path, relative to the working directory unless absolute. Account, board, and provider settings live here.                                                                                                        |
| `ACC_LITELLM_API_KEY` | unset                                    | Optional credential for the separately managed LiteLLM endpoint. Set it privately in the server environment or `.env`; never put it in the endpoint URL or provider settings.                                                    |
| `ACC_CLIENT_DIR`      | automatic                                | Optional path to verified built client assets; normally leave unset.                                                                                                                                                             |

The app is local-only even with `NODE_ENV=production`. Protect your database, `.env`, and backups; they contain local application data. See [development setup](dev/development.md#database) for SQLite troubleshooting.

## Configure LiteLLM

Start a separately managed OpenAI-compatible LiteLLM endpoint and identify a model alias it serves. If it requires a key, set `ACC_LITELLM_API_KEY` privately before starting the app. Endpoint and model settings are stored in the database, while the credential is read from the server environment. The settings UI is not implemented yet: use the authenticated API below.

Sign in to the app, open the browser developer console on its page, and paste the following after replacing the endpoint and model alias. This example marks the route `unknown`, which does not permit local-only runs. Only mark a route `local` and set `operatorConfirmedLocal: true` if you have verified that the LiteLLM operator routes that alias locally. The app cannot verify the operator's actual upstream routing.

```js
(async () => {
  const endpoint = 'http://127.0.0.1:4000';
  const model = 'replace-with-model-alias';
  const session = await (await fetch('/api/v1/session')).json();
  const currentResponse = await fetch('/api/v1/provider/settings');
  if (!currentResponse.ok) throw new Error(await currentResponse.text());
  const current = await currentResponse.json();
  const response = await fetch('/api/v1/provider/settings', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': session.csrfToken,
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      endpoint,
      defaultModel: model,
      models: [{ alias: model, classification: 'unknown', operatorConfirmedLocal: false }],
      roleOverrides: {},
      reviewerAlternatives: [],
      expectedRevision: current.settings?.revision ?? 0,
    }),
  });
  console.log(response.status, await response.json());
})();
```

This replaces the existing provider settings; to preserve multiple models and role overrides, include them in the request. Each override and reviewer alternative must refer to a listed alias. A revision conflict means settings changed concurrently: fetch the current settings and reconcile before retrying. HTTP is permitted only for loopback or validated localhost; other endpoints require HTTPS. URLs cannot include credentials, queries, or fragments.

To check connectivity and capabilities, run this in the same signed-in console:

```js
(async () => {
  const session = await (await fetch('/api/v1/session')).json();
  const response = await fetch('/api/v1/provider/probe', {
    method: 'POST',
    headers: { 'x-csrf-token': session.csrfToken },
  });
  console.log(response.status, await response.json());
})();
```

The report covers reachability, authentication, model availability, tool calling and structured output. Unsupported or unproven capabilities block dependent roles. A real Windows LiteLLM demonstration remains outstanding; see [provider evidence](test-results/f3-provider-evidence.md).

### Reviewer retry timing (optional)

After a retryable reviewer outage the service retries the review and then falls back to a configured eligible reviewer. The shipped defaults are retries at 5, 15 and 30 seconds after the first failure and a fallback at 60 seconds (the spec-proposed values in [ADR 0008](decisions/0008-review-cycle-and-outage-configuration.md)). The window and each delay are configurable operator settings — add an optional `retryConfig` field to the same settings `PUT` request from the section above (the settings document is replaced whole, so include every field you want to keep):

```js
body: JSON.stringify({
  endpoint,
  defaultModel: model,
  models: [{ alias: model, classification: 'unknown', operatorConfirmedLocal: false }],
  roleOverrides: {},
  reviewerAlternatives: [],
  // Optional: retry delays in seconds (non-empty, non-negative) and the
  // fallback delay in seconds (non-negative). Omit the field entirely to
  // keep the shipped defaults.
  retryConfig: { retryDelaysSeconds: [5, 15, 30], fallbackDelaySeconds: 60 },
  expectedRevision: current.settings?.revision ?? 0,
}),
```

A save is validated before it is stored: a malformed window (an empty delay list, a negative or non-finite delay, a fractional or overflow-prone magnitude, a null/boolean/numeric-string value, or an unknown key) is refused with HTTP 400 and the stored settings are left unchanged. The supported precision is whole seconds: every value must be a non-negative whole number whose millisecond product is a safe integer, and the computed absolute deadline (window start plus the configured offset) must remain a safe integer — an unschedulable deadline is never scheduled; the run pauses with an actionable `reviewer_outage` issue instead. The timing is part of the request's idempotency intent: reusing an idempotency key with different timing conflicts (HTTP 409) instead of silently replaying. The effective timing is read from the stored settings at every scheduling decision, so a save applies to the next retry decision without a restart; rows already persisted keep their absolute deadlines. Note: a retry already queued against a settings revision pauses actionably if you save settings during the outage (the revision-drift rule) — your save takes effect on the next episode. Because the settings document is replaced whole, a `PUT` that omits `retryConfig` clears a previously configured window and resumes the shipped defaults. When the fallback exhausts the available routes, or the stored timing cannot be decoded (only possible by writing the database directly), the run pauses with an actionable `reviewer_outage` issue rather than retrying silently; a valid settings save restores the chain.

## Troubleshooting

- **No account or login fails:** run account setup in an interactive terminal, and verify the account command and server use the same `DB_PATH`. Use reset if necessary.
- **Page unavailable or port in use:** check the server terminal for errors, stop the other process or choose another `PORT`, restart, and open the matching address.
- **Provider unavailable:** verify the separate LiteLLM service, endpoint, model alias and optional key, then run the probe. The app does not start LiteLLM for you.
- **Missing client assets:** run `npm run launch` to build them. An explicitly set `ACC_CLIENT_DIR` must point to valid built assets.

## Docker Compose (experimental)

Docker Desktop or Docker Engine with Compose is an optional alternative to installing Node on the host. This flow is for local use and needs an available host port 3000. Containerized workspace execution and mounting host projects are not yet verified; no workspace is mounted by default. See the [container decision](decisions/0006-local-compose.md) and [acceptance criteria](acceptance/container-acceptance.md).

1. Create `.env.container` in the repository root with the following lines. Replace the secret with a unique random value of at least 32 characters, for example one generated by `docker run --rm node:26.12.1-bookworm-slim node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Set the LiteLLM key only if needed. Keep the file private; it is Git-ignored. Environment variables in the invoking shell override values in this file.

   ```dotenv
   SESSION_SECRET=replace-with-a-unique-random-secret-at-least-32-characters
   # ACC_LITELLM_API_KEY=your-key-if-needed
   ```

2. Run `docker compose --env-file .env.container up -d --build`. The app stores its database in the `app-data` named volume and listens behind the proxy at http://127.0.0.1:3000.
3. In an interactive terminal run `docker compose --env-file .env.container exec app node dist/server/cli/host-auth.js setup`, then open the address and sign in. For password reset, replace `setup` with `reset`. These commands and the running app share the same database. Do not supply the password as a command-line argument.
4. Stop with `docker compose --env-file .env.container down`. This retains the named volume; `down -v` deletes it and its account and board data. Restart with `up -d`; rebuild with `up -d --build` after changing code. To restart or recover the services, run `down` followed by `up -d` together: restarting just the app can leave the proxy attached to an obsolete network namespace.

The app itself remains loopback-bound inside the container. A proxy shares its network namespace and listens on container interfaces; Compose publishes it only on host loopback. Other processes able to reach that container network can contact the proxy and forge a loopback Host header, so trust the Docker host, daemon, and attached networks. Docker and this proxy are not an execution sandbox or LAN access mechanism.

Container loopback is separate from host loopback. A LiteLLM server on the host at `127.0.0.1` is therefore not automatically reachable at that address from the app. Existing provider rules require HTTPS for non-loopback endpoints; to use an HTTP LiteLLM service locally, arrange for it to share the app container's network namespace and configure its loopback address, or use an appropriately secured HTTPS endpoint. The container does not start LiteLLM. Credentials must be supplied to the app environment, and provider settings use the API procedure above. Keep the session secret stable across restarts.

For diagnostics, use `docker compose --env-file .env.container logs app proxy`. `npm run test:container` runs a separate Docker acceptance check in a uniquely named Compose project and removes its own test volume; it builds images and requires a working Docker daemon and Compose with `!override` support. It does not test interactive account setup or a real LiteLLM instance.
