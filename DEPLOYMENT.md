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

For production, set `NODE_ENV=production`, `DATABASE_URL`, and `JWT_SECRET` before starting. If `ADMIN_EMAIL` is set, also configure `ADMIN_BOOTSTRAP_TOKEN` before starting.

## Startup writes and health checks

The pre-deploy `npm run db:migrate` command does not start the web server or simulator. On `npm start`, the server creates the demo match only when `SIMULATOR_ENABLED=true`; in that mode, it starts the simulator after listening and persists a delivery every 2.5 seconds. With the default `SIMULATOR_ENABLED=false`, the server does not seed or automatically simulate a demo match, though it can load a demo match that already exists in the database. `GET /api/health` only runs `SELECT 1` and returns a small status response, so polling the health endpoint does not itself write match data.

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
