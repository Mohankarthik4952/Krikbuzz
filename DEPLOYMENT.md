# Deployment guide

Krikbuzz Live deploys as one Node.js process connected to PostgreSQL, with no separate frontend build step.

## Prerequisites

- Node.js 20 or newer.
- A PostgreSQL database and a database user with permissions to apply the Prisma migrations.
- A deployment platform that supports long-lived HTTP and WebSocket connections.

## Configure environment

Copy `.env.example` to `.env` for local work, or set these variables in the hosting provider's secret/environment manager:

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Neon pooled PostgreSQL URL used by the running app. Use least-privilege credentials and preserve the SSL parameters. |
| `DIRECT_URL` | Yes for Prisma commands | Matching direct, unpooled Neon URL used by migrations; preserve the SSL parameters. |
| `JWT_SECRET` | Yes | Random secret of at least 32 characters. |
| `PORT` | Host-provided | The server reads this value; do not replace it with a fixed dashboard port. |
| `HOST` | No | Set to `0.0.0.0` so the service is reachable through the host's network. |
| `SIMULATOR_ENABLED` | No | Defaults to `false`; set to `true` only when the demo match should be created and simulated. |
| `CRICKET_FEED_ENABLED` | No | Defaults to `false`. Set to `true` to poll Cricket Data's documented `cricScore` endpoint. |
| `CRICKET_API_KEY` | With feed enabled | Cricket Data API key. Server-side secret only; never put it in frontend configuration. |
| `CRICKET_POLL_INTERVAL_SECONDS` | No | Minimum seconds between requests; defaults to `900` (15 minutes), accepts `30`–`86400`. Configure it to fit the API plan quota. |
| `CRICKET_FEED_DAILY_LIMIT` | No | Maximum requests Krikbuzz may make per UTC day; defaults to `100`. Set this at or below the remaining daily quota for the Cricket Data account. |
| `NODE_ENV` | Production | Set to `production` for a deployment. |
| `ADMIN_EMAIL` | Recommended | Email used for the initial administrator account. |
| `ADMIN_BOOTSTRAP_TOKEN` | Required with production `ADMIN_EMAIL` | Random secret of at least 32 characters; required in the admin signup request header. |
| `AI_API_URL` | No | OpenAI-compatible chat-completions URL; configure together with key and model. |
| `AI_API_KEY` | No | Secret provider key. Never expose it in frontend configuration. |
| `AI_MODEL` | No | Provider model name. |

Generate secrets using a trusted secret manager or a cryptographically secure random generator. Do not commit `.env` or paste secret values into issue trackers or logs.

## Build, migrate, and start

The repository includes [render.yaml](./render.yaml) for one Render Node.js web service with one instance. Render can use its Blueprint settings directly; the `DATABASE_URL` and `DIRECT_URL` values are entered into Render's environment manager. There is no separate frontend build step. Prisma CLI is a development dependency, so include development dependencies during the build and keep Prisma available to the migration/release command.

Build command:

```text
npm ci --include=dev && npm run db:generate
```

Pre-deploy/release command:

```text
npm run db:migrate
```

Start command:

```text
npm start
```

Set `DATABASE_URL` to the Neon pooled runtime URL and `DIRECT_URL` to its matching direct, unpooled URL; preserve all SSL parameters on both. Keep both URLs and authentication secrets in Render's environment manager, never in the repository. `npm run db:migrate` runs `prisma migrate deploy` against `DIRECT_URL`; it does not run `migrate dev` or `db push`. The server uses `DATABASE_URL`, binds to `0.0.0.0` on the platform-provided `PORT`, and starts the demo simulator only when `SIMULATOR_ENABLED=true`. Ensure the release command has the Prisma CLI installed.

The Render configuration defaults both the simulator and cricket feed off. To enable real match scores, set `CRICKET_FEED_ENABLED=true`, add the private `CRICKET_API_KEY`, and set the polling interval and daily request ceiling to values allowed by your Cricket Data plan. The default 900-second interval and 100-request ceiling are conservative defaults, not a statement of the account's plan quota. Request timestamps and the daily counter are stored in PostgreSQL, so restarts do not reset Krikbuzz's limit. If Cricket Data includes `hitsToday` and `hitsLimit`, the server also stops polling when the provider-reported daily limit is reached. Use one service instance and avoid overlapping application processes. Keep `SIMULATOR_ENABLED=false`; the demo simulator only uses the separate `demo` match and cannot update provider matches.

The server calls Cricket Data's `https://api.cricapi.com/v1/cricScore` endpoint with the `apikey` query parameter; the key is read from `CRICKET_API_KEY` only on the server. `cricScore` provides match-level scores and status, not delivery-level commentary, squads, or a full scorecard. Those fields are not synthesized: provider matches show only team scores, match type/status, and provider status text when supplied. Existing demo ball-by-ball features remain simulator-only. Feed updates identify matches by provider and external match ID and update provider-owned match fields, leaving chat and predictions attached. Predictions are rejected on summary-only provider matches because delivery-level results are unavailable.

For production, set `NODE_ENV=production`, `DATABASE_URL`, and `JWT_SECRET` before starting. If `ADMIN_EMAIL` is set, also configure `ADMIN_BOOTSTRAP_TOKEN` before starting.

## Database migration and release steps

This release requires Prisma migration `20261224120000_cricket_feed`. It adds nullable provider/external-ID, score, status, match-type, scheduled-time, and last-feed-update fields to `Match`, adds a unique provider/external-match-ID index, and creates `CricketFeedState` for persisted request pacing and quota state. Existing match, prediction, chat, and delivery rows are not deleted or rewritten by this migration.

For a deployment, use these steps:

1. Back up PostgreSQL and confirm that the backup can be restored. Review the migration SQL in `prisma/migrations/20261224120000_cricket_feed/migration.sql`.
2. In Render's environment manager, configure the existing database and application secrets. Keep `SIMULATOR_ENABLED=false`. To enable the real feed, set `CRICKET_FEED_ENABLED=true`, add `CRICKET_API_KEY` as a secret, and set `CRICKET_POLL_INTERVAL_SECONDS` and `CRICKET_FEED_DAILY_LIMIT` within the account's plan limits. Leave the feed disabled until the key and quota settings are ready.
3. Keep the Render service at one instance. Trigger the release using the configured Blueprint. The build runs `npm ci --include=dev && npm run db:generate`; Render's pre-deploy step runs `npm run db:migrate`, which applies the pending migration with Prisma's deploy workflow before the new server starts.
4. Confirm the pre-deploy migration succeeds, then check `GET /api/health` and `GET /api/matches`. When enabled, `/api/matches` includes feed enabled/last-updated/stale metadata. Check the browser match centre and `/ws` score updates while a feed update is available.
5. Monitor Cricket Data's account usage and the feed's last-updated/stale indicator. Reduce polling frequency or daily limit if the plan's remaining quota is lower than configured. Never put the provider key in frontend assets, source control, or client requests.

No database connection, migration, or deployment has been run as part of this preparation.

## Startup writes and health checks

The pre-deploy `npm run db:migrate` command does not start the web server or simulator. On `npm start`, the server creates the demo match only when `SIMULATOR_ENABLED=true`; in that mode, it starts the simulator after listening and persists a delivery every 2.5 seconds. With the default `SIMULATOR_ENABLED=false`, the server does not seed or automatically simulate a demo match, though it can load a demo match that already exists in the database. With `CRICKET_FEED_ENABLED=true`, startup may make one provider request if the persisted poll interval and daily quota permit it. Feed errors preserve the last successfully stored data and `/api/matches` reports the last successful update and stale status. `GET /api/health` only runs `SELECT 1` and returns a small status response; it does not poll the provider.

The Render configuration defaults the simulator off. Set `SIMULATOR_ENABLED=true` in Render only when intentionally enabling the demo match. Use a separate Neon branch for previews and tests, keep exactly one production instance, and avoid overlapping old and new server processes during rollouts where the hosting platform permits it. Starting a second process with the simulator enabled against the same database starts another simulator and can create unintended deliveries.

## Create the initial production administrator

Send the configured bootstrap token only from a trusted administrative environment. The signup JSON remains `{ "email", "password", "name" }`; the token is sent in a header:

```powershell
$headers = @{ "X-Admin-Bootstrap-Token" = $env:ADMIN_BOOTSTRAP_TOKEN }
$body = @{
  email = $env:ADMIN_EMAIL
  password = "replace-with-a-unique-strong-password"
  name = "Match Administrator"
} | ConvertTo-Json

Invoke-RestMethod `
  -Uri "https://your-host.example/api/auth/signup" `
  -Method Post `
  -Headers $headers `
  -ContentType "application/json" `
  -Body $body
```

Keep the bootstrap token in the hosting secret manager. The server never returns it. Do not use the example email/password values for a public deployment.

## Host and reverse-proxy requirements

- Terminate HTTPS at the host or a trusted reverse proxy.
- Preserve WebSocket `Upgrade` and `Connection` headers and allow long-lived `/ws` connections.
- Route HTTP and WebSocket traffic to the same application instance.
- Configure health checks against `GET /api/health`; a healthy server returns HTTP 200 with `{ "status": "ok" }`.
- Configure exactly one service instance/replica. Do not enable multiple replicas or clustering with the current simulator implementation.
- Configure automatic restarts and send `SIGTERM` for graceful shutdown.
- Back up PostgreSQL and test restore procedures before production use.
- Configure per-client authentication throttling at the edge when the host uses a reverse proxy; the application sees the proxy's network address unless the proxy integration is explicitly adapted.

No external deployment, public URL, TLS configuration, or production database is included or claimed here.

## Known release blockers and limits

- The current process keeps active match state and chat rate-limit state in memory. Multi-instance operation is unsupported.
- The production admin bootstrap token protects claiming the configured admin email, but the application does not implement email verification.
- Run `npm audit` before deployment. At the current lockfile, the Prisma configuration dependency tree has unresolved high-severity advisories; do not apply a breaking Prisma major upgrade without validating migrations and generated client compatibility.
