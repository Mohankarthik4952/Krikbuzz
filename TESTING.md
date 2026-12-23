# Testing and validation

## Run automated tests

```powershell
npm test
```

The default suite uses the in-memory store and covers the HTTP contract, authentication and admin bootstrap, prediction uniqueness/locking/scoring, HTTP and WebSocket replay ordering, chat moderation/rate limiting, grounded match answers, innings summaries, and a 50-client broadcast check.

The 50-client test starts the timer before issuing the simulation request and checks that all clients receive the same sequence within one second. Its reported elapsed time is a local in-process measurement, not a production or internet latency guarantee.

## PostgreSQL integration test

Use an isolated, disposable PostgreSQL database. Set both `DATABASE_URL` and `TEST_DATABASE_URL` to that database, then:

```powershell
npm run db:generate
npm run db:migrate
npm run test:postgres
```

The integration test writes a user, prediction, chat message, and delivery, closes the app, starts it again, and checks that login, leaderboard data, HTTP ball replay, WebSocket replay, and chat history survive the restart. Do not point it at a production database.

## Schema and code checks

```powershell
$env:DATABASE_URL = "postgresql://user:password@localhost:5432/krikbuzz?schema=public"
npm exec prisma -- validate
node --check .\server.js
node --check .\database.js
node --check .\public\app.js
```

## Manual browser check

Run the app against a development/test database, open `/`, verify the live score and commentary update, and exercise signup, prediction, chat, Ask the Match, and innings summaries. Check a narrow viewport (for example 390 px), keyboard-only navigation, and screen-reader status announcements. A browser check should not be described as a production load or accessibility certification.

## Current validation record

The final run in this workspace passed 13 tests with 1 PostgreSQL integration test skipped and no failures. Prisma schema validation and client generation succeeded. The 50-client local delivery check was measured at 2.71 ms.

The browser UI was exercised at a 375 CSS-pixel mobile viewport and a 1425 CSS-pixel desktop viewport. Neither had horizontal overflow. Signup, Ask the Match, prediction submission, and chat submission worked in the browser. This was a browser smoke test, not a full accessibility audit.

The PostgreSQL restart test was skipped because `TEST_DATABASE_URL` was not configured, so database restart behavior was not verified in that run.

`npm audit` reports four high-severity findings in the Prisma configuration dependency tree (`deepmerge-ts` and `effect`). The available automatic fix requires a breaking Prisma major upgrade; the current application has not been migrated to that major. Recheck advisories and validate an upstream compatible fix before production release.
