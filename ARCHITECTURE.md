# Krikbuzz Live architecture

## Components

- **Browser client:** Static HTML, CSS, and JavaScript served by the Node.js process from `public/`. It uses same-origin HTTP and WebSocket connections; no frontend build step is required.
- **Application server:** `server.js` hosts the HTTP API, static files, match simulator, JWT authentication, predictions, chat, Ask the Match, AI hooks, and WebSocket rooms.
- **Persistence:** `database.js` uses Prisma Client with PostgreSQL. `prisma/schema.prisma` and the initial migration define users, matches, balls, predictions, chat, and innings summaries.
- **AI provider:** Optional OpenAI-compatible chat-completions API configured on the server. Provider keys are not sent to the browser.

## Delivery and replay flow

1. The demo simulator creates a delivery and updates active in-memory match state.
2. The store commits the delivery and related match/prediction/summary changes to PostgreSQL.
3. Only after the commit succeeds does the server publish the ball to connected WebSocket clients.
4. `GET /api/matches/:id/balls?since=N` queries PostgreSQL for balls with sequence greater than `N`, ordered ascending.
5. A new WebSocket client is registered in replay mode. The server captures the current high-water sequence, reads the persisted range up to it, sends those balls in order, and queues live events while the read is pending. It then drains queued events before switching the connection to normal live delivery.
6. If a client is too slow and its send buffer exceeds the configured limit, the server closes it with a retryable status. The client reconnects with its last received sequence and catches up.

The scorecard counts legal balls only. Runs include bat runs and extras; wides and no-balls do not advance legal-ball count, while byes and leg-byes do.

## Authentication and authorization

- Passwords are hashed with Node.js `scrypt` and a per-user random salt.
- The server signs short-format HS256 bearer tokens with `JWT_SECRET`; the token expires after seven days.
- The server reads a user's role from its stored account rather than trusting a role supplied by the browser.
- HTTP responses include a restrictive same-origin content security policy and standard content-type, framing, and referrer protections.
- In production, claiming the configured `ADMIN_EMAIL` also requires the `X-Admin-Bootstrap-Token` header. Set a random token of at least 32 characters. This prevents an unauthenticated visitor from claiming the admin email first.
- The server does not implement email verification. Protect public production registration accordingly; the admin bootstrap token is the control for initial admin registration.

## Predictions, chat, and AI

- A unique database constraint prevents duplicate predictions for one user/match/cycle/innings/over. Predictions are scored when the over closes, and score changes are persisted with match state.
- Chat submissions are limited to five per user in a ten-second window, and signup/login to 20 attempts per network peer per minute. Both limits are process-local. The deterministic moderation fallback checks a small set of abusive phrases; a configured AI moderation failure returns an error instead of allowing the message through.
- Commentary and innings summaries use recorded delivery facts. Delivery broadcasts are not blocked by asynchronous commentary. Ask the Match computes supported answer values in application code; AI may classify a question but does not provide the numeric answer.

## Deployment and scaling boundaries

The supported topology is one Node.js application process connected to one PostgreSQL database. Active match state and chat rate-limit windows are process-local. Running two instances would split simulators, fan-out, and rate-limit state, so use one instance unless a shared simulator/event coordination layer is added and tested.

The current process retains delivery history in memory for live calculations and startup recovery. The HTTP history and WebSocket replay paths query PostgreSQL, but this does not remove the memory cost of the active in-memory match. Long-running/high-volume production should add bounded in-memory state and database-backed aggregate queries before scaling.

No public host, domain, TLS certificate, or production database is provisioned by this repository.
