const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const WebSocket = require("ws");
const { createSystem } = require("../server");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("Prisma PostgreSQL preserves users, predictions, chat, and delivery replay", {
  skip: !databaseUrl,
}, async () => {
  const previous = {
    databaseUrl: process.env.DATABASE_URL,
    adminEmail: process.env.ADMIN_EMAIL,
    adminBootstrapToken: process.env.ADMIN_BOOTSTRAP_TOKEN,
    jwtSecret: process.env.JWT_SECRET,
    nodeEnv: process.env.NODE_ENV,
  };
  process.env.DATABASE_URL = databaseUrl;
  process.env.ADMIN_EMAIL = `admin-${crypto.randomUUID()}@example.test`;
  process.env.ADMIN_BOOTSTRAP_TOKEN = crypto.randomBytes(32).toString("hex");
  process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
  process.env.NODE_ENV = "production";
  const email = process.env.ADMIN_EMAIL;
  const password = "postgres-test-pass";
  let system;

  async function request(baseUrl, route, token, body, extraHeaders = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  try {
    system = createSystem({ simulator: false, seedDemoMatch: true });
    const address = await system.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const signup = await request(baseUrl, "/api/auth/signup", null, {
      email,
      name: "Postgres Test Admin",
      password,
    }, { "X-Admin-Bootstrap-Token": process.env.ADMIN_BOOTSTRAP_TOKEN });
    assert.equal(signup.status, 201);

    const createdMatch = await request(baseUrl, "/api/matches", signup.body.token, {
      homeTeam: "New Zealand",
      awayTeam: "Pakistan",
      title: `Restart check ${crypto.randomUUID()}`,
      format: "ODI",
      startTime: "2027-01-15T10:00:00.000Z",
      status: "UPCOMING",
    });
    assert.equal(createdMatch.status, 201);

    const prediction = await request(baseUrl, "/api/matches/demo/predictions", signup.body.token, {
      innings: 1,
      over: 1,
      bucket: "6-10",
    });
    assert.equal(prediction.status, 201);
    const chat = await request(baseUrl, "/api/matches/demo/chat", signup.body.token, {
      text: "PostgreSQL persistence test",
    });
    assert.equal(chat.status, 201);
    const simulated = await request(baseUrl, "/api/matches/demo/simulate", signup.body.token, {});
    assert.equal(simulated.status, 201);
    const seq = simulated.body.ball.seq;
    await system.close();
    system = null;

    system = createSystem({ simulator: false, seedDemoMatch: true });
    const recoveredAddress = await system.listen(0, "127.0.0.1");
    const recoveredUrl = `http://127.0.0.1:${recoveredAddress.port}`;
    const health = await fetch(`${recoveredUrl}/api/health`);
    assert.deepEqual(await health.json(), { status: "ok" });
    const login = await request(recoveredUrl, "/api/auth/login", null, { email, password });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.role, "admin");
    const recoveredMatches = await fetch(`${recoveredUrl}/api/matches`);
    const recoveredMatchList = await recoveredMatches.json();
    const recoveredMatch = recoveredMatchList.matches.find((match) => match.id === createdMatch.body.match.id);
    assert.ok(recoveredMatch);
    assert.equal(recoveredMatch.title, createdMatch.body.match.title);
    assert.equal(recoveredMatch.matchType, "ODI");
    assert.equal(recoveredMatch.status, "UPCOMING");

    const ballsResponse = await fetch(`${recoveredUrl}/api/matches/demo/balls?since=${seq - 1}`);
    const balls = await ballsResponse.json();
    assert.equal(balls.balls[0].seq, seq);
    const leaderboardResponse = await fetch(`${recoveredUrl}/api/matches/demo/leaderboard`);
    const leaderboard = await leaderboardResponse.json();
    assert.equal(leaderboard.leaderboard[0].predictions, 1);

    const socket = new WebSocket(
      `ws://127.0.0.1:${recoveredAddress.port}/ws?matchId=demo&since=${seq - 1}`,
    );
    const replay = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("PostgreSQL WebSocket replay timed out.")), 2_000);
      const received = {};
      socket.once("error", reject);
      socket.once("message", (data) => {
        const message = JSON.parse(data.toString());
        received[message.type] = message;
        if (received.ball && received.chat) {
          clearTimeout(timeout);
          resolve(received);
        } else {
          socket.on("message", onMessage);
        }
      });
      function onMessage(data) {
        const message = JSON.parse(data.toString());
        received[message.type] = message;
        if (received.ball && received.chat) {
          clearTimeout(timeout);
          resolve(received);
        }
      }
    });
    socket.close();
    assert.equal(replay.ball.seq, seq);
    assert.equal(replay.chat.message.text, "PostgreSQL persistence test");
  } finally {
    if (system) await system.close();
    for (const [key, value] of [
      ["DATABASE_URL", previous.databaseUrl],
      ["ADMIN_EMAIL", previous.adminEmail],
      ["ADMIN_BOOTSTRAP_TOKEN", previous.adminBootstrapToken],
      ["JWT_SECRET", previous.jwtSecret],
      ["NODE_ENV", previous.nodeEnv],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
