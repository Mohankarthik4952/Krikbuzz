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
| `DATABASE_URL` | Yes | PostgreSQL connection URL. Use TLS and least-privilege credentials in production. |
| `DIRECT_URL` | When `DATABASE_URL` uses Neon pooling | Matching unpooled Neon URL for Prisma CLI migrations; preserve `sslmode=require`. |
| `JWT_SECRET` | Yes | Random secret of at least 32 characters. |
| `PORT` | No | Defaults to `3000`; use the port assigned by the host. |
| `HOST` | No | Defaults to `0.0.0.0`. |
| `NODE_ENV` | Production | Set to `production` for a deployment. |
| `ADMIN_EMAIL` | Recommended | Email used for the initial administrator account. |
| `ADMIN_BOOTSTRAP_TOKEN` | Required with production `ADMIN_EMAIL` | Random secret of at least 32 characters; required in the admin signup request header. |
| `AI_API_URL` | No | OpenAI-compatible chat-completions URL; configure together with key and model. |
| `AI_API_KEY` | No | Secret provider key. Never expose it in frontend configuration. |
| `AI_MODEL` | No | Provider model name. |

Generate secrets using a trusted secret manager or a cryptographically secure random generator. Do not commit `.env` or paste secret values into issue trackers or logs.

## Install, migrate, and start

Run these commands from the project directory in the release environment:

```powershell
npm ci
npm run db:generate
npm run db:migrate
npm start
```

`npm run db:migrate` applies committed Prisma migrations. The server also verifies database connectivity at startup when loading persisted state. The demo simulator starts after the HTTP listener is ready.

For production, set `NODE_ENV=production`, `DATABASE_URL`, and `JWT_SECRET` before starting. If `ADMIN_EMAIL` is set, also configure `ADMIN_BOOTSTRAP_TOKEN` before starting.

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
- Configure health checks against `GET /api/health`.
- Run exactly one application instance with the current simulator implementation.
- Configure automatic restarts and send `SIGTERM` for graceful shutdown.
- Back up PostgreSQL and test restore procedures before production use.
- Configure per-client authentication throttling at the edge when the host uses a reverse proxy; the application sees the proxy's network address unless the proxy integration is explicitly adapted.

No external deployment, public URL, TLS configuration, or production database is included or claimed here.

## Known release blockers and limits

- The current process keeps active match state and chat rate-limit state in memory. Multi-instance operation is unsupported.
- The production admin bootstrap token protects claiming the configured admin email, but the application does not implement email verification.
- Run `npm audit` before deployment. At the current lockfile, the Prisma configuration dependency tree has unresolved high-severity advisories; do not apply a breaking Prisma major upgrade without validating migrations and generated client compatibility.
