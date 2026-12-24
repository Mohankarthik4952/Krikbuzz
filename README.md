# Krikbuzz Live

Krikbuzz Live is a mobile-first cricket match centre with an opt-in demo simulator. It combines a live scorecard and delivery feed with replayable WebSockets, fan predictions, chat, and match answers grounded in recorded data.

## Features

- **Live match centre:** delivery-by-delivery score updates, commentary, and innings summaries.
- **Reconnect replay:** clients provide their last sequence number and receive persisted deliveries in order before live updates.
- **Predictions:** predict the next over's runs bucket; submissions lock when the over starts and are scored when it ends.
- **Fan chat:** authenticated, rate-limited chat with abuse moderation.
- **Ask the Match:** answers use match data and decline questions the stored data cannot answer.
- **Authentication and roles:** fan and admin accounts, hashed passwords, expiring bearer tokens, and server-enforced admin actions.
- **Opt-in demo:** set `SIMULATOR_ENABLED=true` to create the `demo` match and generate deliveries every 2.5 seconds. It defaults to `false`.

## Requirements

- Node.js 20 or newer
- PostgreSQL (a Neon PostgreSQL database is supported)

## Run locally

1. Clone the repository and install dependencies:

   ```powershell
   git clone https://github.com/Mohankarthik4952/Krikbuzz.git
   cd Krikbuzz
   npm ci
   ```

2. Create your local environment file:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Edit `.env` and set:
   - `DATABASE_URL` to your PostgreSQL runtime connection. For Neon, use the pooled URL.
   - `DIRECT_URL` to the corresponding direct, unpooled PostgreSQL connection for migrations.
   - `JWT_SECRET` to a new, private secret with at least 32 characters.
   - `ADMIN_EMAIL` to the email address that should receive the administrator role.
   - `ADMIN_BOOTSTRAP_TOKEN` to a separate private secret. Production admin signup requires it.
   - Set `SIMULATOR_ENABLED=true` to run the local demo match. Leave it `false` to avoid creating demo match data.

   Keep `sslmode=require` on Neon connection URLs. Never commit `.env` or paste secret values into source files.

4. Generate the Prisma client, apply migrations, and start the application:

   ```powershell
   npm run db:generate
   npm run db:migrate
   npm run dev
   ```

5. Open [http://localhost:3000](http://localhost:3000). With `SIMULATOR_ENABLED=true`, the demo match is available without signing in; with it disabled, the app shows that no live match is available. Sign up to use predictions and chat when a match is active.

The configured PostgreSQL database must already exist. Prisma migrations use `DIRECT_URL`; the app uses `DATABASE_URL`.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Runtime PostgreSQL connection string |
| `DIRECT_URL` | Yes | Direct PostgreSQL connection used by Prisma migrations |
| `JWT_SECRET` | Yes | Signs authentication tokens; use a unique secret of at least 32 characters |
| `ADMIN_EMAIL` | Recommended | Email address eligible for the admin role |
| `ADMIN_BOOTSTRAP_TOKEN` | Production admin signup | Separate secret sent in the `X-Admin-Bootstrap-Token` header |
| `NODE_ENV` | No | Set to `production` for a deployment |
| `HOST` | No | Bind address; defaults to `0.0.0.0` |
| `PORT` | No | HTTP port; defaults to `3000` |
| `SIMULATOR_ENABLED` | No | Defaults to `false`; set to `true` to seed and run the demo match |
| `AI_API_URL` | No | OpenAI-compatible chat-completions endpoint |
| `AI_API_KEY` | No | API key for the optional AI provider |
| `AI_MODEL` | No | Model name for the optional AI provider |

`.env.example` contains placeholders only. Generate separate random values for `JWT_SECRET` and `ADMIN_BOOTSTRAP_TOKEN`; do not reuse credentials.

## API

All API routes are under `/api`:

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/health` | Health check |
| `POST` | `/auth/signup` | Create an account |
| `POST` | `/auth/login` | Sign in |
| `GET` | `/matches` | List matches |
| `GET` | `/matches/:id/balls?since=<seq>` | Read deliveries after a sequence number |
| `GET` | `/matches/:id/leaderboard` | Read the prediction leaderboard |
| `GET` | `/matches/:id/summaries` | Read innings summaries |
| `POST` | `/matches/:id/predictions` | Submit an over prediction |
| `POST` | `/matches/:id/chat` | Send a chat message |
| `POST` | `/matches/:id/ask` | Ask a question about the match |
| `POST` | `/matches/:id/simulate` | Simulate a delivery (admin only) |

Protected routes use `Authorization: Bearer <token>`. Signup and login accept JSON. For an admin signup in production, also send `X-Admin-Bootstrap-Token: <ADMIN_BOOTSTRAP_TOKEN>`; ordinary fan signup does not require that header.

### WebSocket

Connect to `/ws?matchId=demo&since=<last-seq>`. The server replays persisted balls after `since` in order, then continues with live messages. Ball messages have `type: "ball"` and an increasing integer `seq`. Other message types include `chat`, `score`, and `summary`.

## Optional AI provider

Set `AI_API_URL`, `AI_API_KEY`, and `AI_MODEL` to enable an OpenAI-compatible chat-completions provider. The live feed is not blocked while AI commentary is generated. Commentary and summaries are based on recorded match facts; Ask the Match derives numeric answers from stored match data rather than relying on model-generated statistics. Without a provider, the app uses its built-in moderation and data-grounded answer behavior.

## Tests

```powershell
npm test
```

The standard suite includes API, authentication, prediction, chat, replay, and 50-client WebSocket delivery checks. The PostgreSQL persistence test can be run with `npm run test:postgres` against a disposable test database configured with `TEST_DATABASE_URL`; do not point it at production data.

## Deployment notes

- Use Node.js 20 or newer and configure the environment variables above in the hosting provider's secret manager.
- Use a managed PostgreSQL database and keep Neon SSL parameters on both database URLs.
- Run `npm run db:generate` and `npm run db:migrate` as part of deployment before starting with `npm start`.
- Set `SIMULATOR_ENABLED=true` only when intentionally enabling demo match writes; otherwise leave it `false`.
- Set `NODE_ENV=production`, use unique JWT and admin bootstrap secrets, and protect the bootstrap token as a secret.
- This implementation runs the simulator, API, and WebSocket hub in one process. Do not horizontally scale it as-is: instances would have independent simulators, rate limits, and WebSocket rooms. Shared coordination and load testing are needed before adding instances.

See [ARCHITECTURE.md](./ARCHITECTURE.md), [DEPLOYMENT.md](./DEPLOYMENT.md), and [TESTING.md](./TESTING.md) for additional details.
