const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const WebSocket = require("ws");
const { createSystem, currentMatch, applyBallScore, inningsSummaryFor, scorePredictions } = require("../server");

let system;
let baseUrl;
let adminToken;
let fanToken;
let lastSeq = 0;
const previousEnvironment = {};

async function post(route, token, body, extraHeaders = {}) {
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

test.before(async () => {
  for (const key of ["ADMIN_EMAIL", "ADMIN_BOOTSTRAP_TOKEN", "JWT_SECRET", "NODE_ENV", "SIMULATOR_ENABLED"]) {
    previousEnvironment[key] = process.env[key];
  }
  process.env.ADMIN_EMAIL = "admin@example.test";
  process.env.ADMIN_BOOTSTRAP_TOKEN = crypto.randomBytes(32).toString("hex");
  process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
  process.env.NODE_ENV = "production";
  process.env.SIMULATOR_ENABLED = "false";
  system = createSystem({ memory: true, simulator: false, seedDemoMatch: true });
  const address = await system.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;

  const deniedAdminSignup = await post("/api/auth/signup", null, {
    email: "admin@example.test",
    name: "Unverified Admin",
    password: "admin-pass-123",
  });
  assert.equal(deniedAdminSignup.status, 403);
  const admin = await post("/api/auth/signup", null, {
    email: "admin@example.test",
    name: "Match Admin",
    password: "admin-pass-123",
  }, { "X-Admin-Bootstrap-Token": process.env.ADMIN_BOOTSTRAP_TOKEN });
  assert.equal(admin.status, 201);
  adminToken = admin.body.token;
  const fan = await post("/api/auth/signup", null, {
    email: "fan@example.test",
    name: "A Fan",
    password: "fan-pass-123",
  });
  assert.equal(fan.status, 201);
  fanToken = fan.body.token;
});

test.after(async () => {
  if (system) await system.close();
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("health and login satisfy the API contract", async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.deepEqual(await health.json(), { status: "ok" });
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  for (const route of ["/", "/matches/demo?tab=scorecard", "/account"]) {
    const page = await fetch(`${baseUrl}${route}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
  }
  const matches = await fetch(`${baseUrl}/api/matches`);
  assert.equal((await matches.json()).matches[0].id, "demo");
  const login = await post("/api/auth/login", null, {
    email: "fan@example.test",
    password: "fan-pass-123",
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, "fan");
  assert.ok(login.body.token);
  const invalidLogin = await post("/api/auth/login", null, {
    email: "fan@example.test",
    password: "wrong-password",
  });
  assert.equal(invalidLogin.status, 401);
});

test("only admins can create valid matches and new matches appear in the shared list", async () => {
  const input = {
    homeTeam: "New Zealand",
    awayTeam: "Pakistan",
    title: "New Zealand vs Pakistan",
    format: "T20",
    startTime: "2027-01-15T10:00:00.000Z",
    status: "UPCOMING",
  };
  const guest = await post("/api/matches", null, input);
  assert.equal(guest.status, 401);
  const fan = await post("/api/matches", fanToken, input);
  assert.equal(fan.status, 403);

  const invalid = await post("/api/matches", adminToken, { ...input, status: "COMPLETED" });
  assert.equal(invalid.status, 400);

  const created = await post("/api/matches", adminToken, input);
  assert.equal(created.status, 201);
  assert.equal(created.body.match.title, input.title);
  assert.equal(created.body.match.homeTeam, input.homeTeam);
  assert.equal(created.body.match.awayTeam, input.awayTeam);
  assert.equal(created.body.match.matchType, input.format);
  assert.equal(created.body.match.status, input.status);
  assert.equal(created.body.match.startTime, input.startTime);

  const matchesResponse = await fetch(`${baseUrl}/api/matches`);
  const matches = await matchesResponse.json();
  assert.ok(matches.matches.some((match) => match.id === created.body.match.id));
});

test("admin-created matches reload from persisted store state after server restart", async () => {
  const persistedState = { users: [], matches: [] };
  const store = {
    async load() {
      return JSON.parse(JSON.stringify(persistedState));
    },
    async persist(state) {
      Object.assign(persistedState, JSON.parse(JSON.stringify(state)));
    },
    async updateCommentary() {},
    async healthCheck() {},
    async disconnect() {},
  };
  let firstServer;
  let restartedServer;
  async function send(base, route, body, token, headers = {}) {
    const response = await fetch(`${base}${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  try {
    firstServer = createSystem({ store, simulator: false });
    const firstAddress = await firstServer.listen(0, "127.0.0.1");
    const firstUrl = `http://127.0.0.1:${firstAddress.port}`;
    const signup = await send(firstUrl, "/api/auth/signup", {
      email: process.env.ADMIN_EMAIL,
      name: "Restart Admin",
      password: "restart-admin-pass",
    }, null, { "X-Admin-Bootstrap-Token": process.env.ADMIN_BOOTSTRAP_TOKEN });
    assert.equal(signup.status, 201);
    const created = await send(firstUrl, "/api/matches", {
      homeTeam: "Sri Lanka",
      awayTeam: "Bangladesh",
      title: "Sri Lanka vs Bangladesh",
      format: "TEST",
      startTime: "2027-02-01T04:00:00.000Z",
      status: "UPCOMING",
    }, signup.body.token);
    assert.equal(created.status, 201);
    await firstServer.close();
    firstServer = null;

    restartedServer = createSystem({ store, simulator: false });
    const restartedAddress = await restartedServer.listen(0, "127.0.0.1");
    const response = await fetch(`http://127.0.0.1:${restartedAddress.port}/api/matches`);
    const matches = await response.json();
    assert.ok(matches.matches.some((match) => match.id === created.body.match.id));
  } finally {
    if (firstServer) await firstServer.close();
    if (restartedServer) await restartedServer.close();
  }
});

test("demo match data and simulator require SIMULATOR_ENABLED=true", async () => {
  const previous = {
    SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED,
    AI_API_URL: process.env.AI_API_URL,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_MODEL: process.env.AI_MODEL,
  };
  let disabledSystem;
  let enabledSystem;
  try {
    delete process.env.AI_API_URL;
    delete process.env.AI_API_KEY;
    delete process.env.AI_MODEL;
    process.env.SIMULATOR_ENABLED = "false";
    disabledSystem = createSystem({ memory: true });
    const disabledAddress = await disabledSystem.listen(0, "127.0.0.1");
    const disabledMatches = await fetch(`http://127.0.0.1:${disabledAddress.port}/api/matches`);
    assert.deepEqual((await disabledMatches.json()).matches, []);
    await disabledSystem.close();
    disabledSystem = null;

    process.env.SIMULATOR_ENABLED = "true";
    enabledSystem = createSystem({ memory: true });
    await enabledSystem.listen(0, "127.0.0.1");
    const demoMatch = enabledSystem.state.matches.find((match) => match.id === "demo");
    assert.ok(demoMatch);
    const deadline = Date.now() + 5_000;
    while (!demoMatch.balls.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(demoMatch.balls.length > 0);
  } finally {
    if (disabledSystem) await disabledSystem.close();
    if (enabledSystem) await enabledSystem.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("disabled simulator does not advance an existing innings break on startup", async () => {
  const systemWithoutSimulation = createSystem({ memory: true, seedDemoMatch: true });
  const match = systemWithoutSimulation.state.matches[0];
  match.status = "BREAK";
  try {
    await systemWithoutSimulation.listen(0, "127.0.0.1");
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    assert.equal(match.status, "BREAK");
  } finally {
    await systemWithoutSimulation.close();
  }
});

test("signup validates input and rejects concurrent duplicate emails", async () => {
  const invalid = await post("/api/auth/signup", null, {
    email: "not-an-email",
    name: "",
    password: "short",
  });
  assert.equal(invalid.status, 400);

  const input = {
    email: "signup-race@example.test",
    name: "Race Fan",
    password: "race-pass-123",
  };
  const results = await Promise.all([
    post("/api/auth/signup", null, input),
    post("/api/auth/signup", null, input),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
});

test("fan predictions are unique and simulation is admin-only", async () => {
  const unauthenticated = await post("/api/matches/demo/predictions", null, {
    innings: 1,
    over: 1,
    bucket: "6-10",
  });
  assert.equal(unauthenticated.status, 401);

  const first = await post("/api/matches/demo/predictions", fanToken, {
    innings: 1,
    over: 1,
    bucket: "6-10",
  });
  assert.equal(first.status, 201);
  const duplicate = await post("/api/matches/demo/predictions", fanToken, {
    innings: 1,
    over: 1,
    bucket: "0-5",
  });
  assert.equal(duplicate.status, 409);

  const denied = await post("/api/matches/demo/simulate", fanToken, {});
  assert.equal(denied.status, 403);
  const simulated = await post("/api/matches/demo/simulate", adminToken, {});
  assert.equal(simulated.status, 201);
  assert.equal(Number.isSafeInteger(simulated.body.ball.seq), true);
  lastSeq = simulated.body.ball.seq;
  const locked = await post("/api/matches/demo/predictions", fanToken, {
    innings: 1,
    over: 1,
    bucket: "11+",
  });
  assert.equal(locked.status, 409);
});

test("ball history supports sequence replay over HTTP and WebSocket", async () => {
  const simulated = await post("/api/matches/demo/simulate", adminToken, {});
  const latest = simulated.body.ball.seq;
  const historyResponse = await fetch(`${baseUrl}/api/matches/demo/balls?since=${lastSeq}`);
  const history = await historyResponse.json();
  assert.equal(history.balls.length, 1);
  assert.equal(history.balls[0].seq, latest);

  const wsUrl = `ws://127.0.0.1:${new URL(baseUrl).port}/ws?matchId=demo&since=${lastSeq}`;
  const replay = await new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const timeout = setTimeout(() => reject(new Error("WebSocket replay timed out.")), 2_000);
    socket.once("error", reject);
    socket.once("message", (data) => {
      clearTimeout(timeout);
      const message = JSON.parse(data.toString());
      socket.close();
      resolve(message);
    });
  });
  assert.equal(replay.type, "ball");
  assert.equal(replay.seq, latest);
  lastSeq = latest;
});

test("WebSocket catch-up delivers replay before live balls without duplicates", async () => {
  const since = lastSeq;
  const first = await post("/api/matches/demo/simulate", adminToken, {});
  assert.equal(first.status, 201);
  const wsUrl = `ws://127.0.0.1:${new URL(baseUrl).port}/ws?matchId=demo&since=${since}`;
  const socket = new WebSocket(wsUrl);
  const received = [];
  const waiters = new Map();
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.type !== "ball") return;
    received.push(message.seq);
    const resolve = waiters.get(message.seq);
    if (resolve) {
      waiters.delete(message.seq);
      resolve(message);
    }
  });
  function waitForSeq(seq) {
    if (received.includes(seq)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiters.delete(seq);
        reject(new Error(`WebSocket did not deliver sequence ${seq}.`));
      }, 2_000);
      waiters.set(seq, () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    await waitForSeq(first.body.ball.seq);
    const second = await post("/api/matches/demo/simulate", adminToken, {});
    assert.equal(second.status, 201);
    await waitForSeq(second.body.ball.seq);
    assert.deepEqual(received, [first.body.ball.seq, second.body.ball.seq]);
    lastSeq = second.body.ball.seq;
  } finally {
    socket.terminate();
  }
});

test("live balls are queued until a delayed history replay completes", async () => {
  let releaseReplay;
  let markReplayStarted;
  const replayGate = new Promise((resolve) => {
    releaseReplay = resolve;
  });
  const replayStarted = new Promise((resolve) => {
    markReplayStarted = resolve;
  });
  const delayedStore = {
    async load() {},
    async persist() {},
    async updateCommentary() {},
    async getBallsSince() {
      markReplayStarted();
      await replayGate;
      return null;
    },
    async healthCheck() {},
    async disconnect() {},
  };
  const delayedSystem = createSystem({ store: delayedStore, simulator: false, seedDemoMatch: true });
  let socket;
  try {
    const address = await delayedSystem.listen(0, "127.0.0.1");
    const match = delayedSystem.state.matches[0];
    const first = await delayedSystem.addBall(match);
    socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws?matchId=demo&since=0`);
    const received = [];
    const bothBalls = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for replay and live balls.")), 2_000);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString());
        if (message.type !== "ball") return;
        received.push(message.seq);
        if (received.length === 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    await replayStarted;
    const second = await delayedSystem.addBall(match);
    releaseReplay();
    await bothBalls;
    assert.deepEqual(received, [first.seq, second.seq]);
  } finally {
    if (releaseReplay) releaseReplay();
    if (socket) socket.terminate();
    await delayedSystem.close();
  }
});

test("50 connected clients receive a delivery within one second", async () => {
  const wsUrl = `ws://127.0.0.1:${new URL(baseUrl).port}/ws?matchId=demo&since=${lastSeq}`;
  const sockets = Array.from({ length: 50 }, () => new WebSocket(wsUrl));
  try {
    await Promise.all(sockets.map((socket) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket client did not connect.")), 2_000);
      socket.once("open", () => {
        clearTimeout(timeout);
        resolve();
      });
      socket.once("error", reject);
    })));
    const received = Promise.all(sockets.map((socket) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Client missed the live delivery.")), 1_000);
      const onMessage = (data) => {
        const message = JSON.parse(data.toString());
        if (message.type !== "ball" || message.seq <= lastSeq) return;
        clearTimeout(timeout);
        socket.off("message", onMessage);
        resolve(message);
      };
      socket.on("message", onMessage);
      socket.once("error", reject);
    })));
    const started = performance.now();
    const simulated = await post("/api/matches/demo/simulate", adminToken, {});
    const messages = await received;
    const latencyMs = performance.now() - started;
    assert.ok(latencyMs < 1_000);
    assert.ok(messages.every((message) => message.seq === simulated.body.ball.seq));
    console.log(`50-client WebSocket delivery completed in ${latencyMs.toFixed(2)} ms.`);
    lastSeq = simulated.body.ball.seq;
  } finally {
    for (const socket of sockets) socket.terminate();
  }
});

test("Ask the match answers from stored data and refuses unsupported facts", async () => {
  const scorer = await post("/api/matches/demo/ask", null, { question: "Who is the top scorer?" });
  assert.equal(scorer.status, 200);
  assert.match(scorer.body.answer, /top scorer with \d+ runs/);
  const unknown = await post("/api/matches/demo/ask", null, { question: "What is the weather tomorrow?" });
  assert.equal(unknown.body.answer, "I can't answer that from the match data currently stored.");
});

test("over scoring awards exact and adjacent buckets and score uses legal balls", () => {
  const match = {
    cycle: 1,
    balls: [
      { cycle: 1, innings: 1, overNumber: 1, totalRuns: 4 },
      { cycle: 1, innings: 1, overNumber: 1, totalRuns: 4 },
      { cycle: 2, innings: 1, overNumber: 1, totalRuns: 11 },
    ],
    predictions: [
      { userId: "exact", cycle: 1, innings: 1, over: 1, bucket: "6-10", scored: false },
      { userId: "below", cycle: 1, innings: 1, over: 1, bucket: "0-5", scored: false },
      { userId: "above", cycle: 1, innings: 1, over: 1, bucket: "11+", scored: false },
    ],
  };
  scorePredictions(match, 1, 1);
  assert.deepEqual(match.predictions.map((prediction) => prediction.points), [10, 3, 3]);
  assert.ok(match.predictions.every((prediction) => prediction.scored));
  const score = currentMatch({
    id: "demo", title: "Test", homeTeam: "India", awayTeam: "Australia",
    battingTeam: "India", bowlingTeam: "Australia", status: "LIVE", innings: 1,
    cycle: 1, runs: 18, wickets: 2, legalBalls: 7, nextSeq: 9, balls: [],
  });
  assert.equal(score.overs, "1.1");
  assert.equal(score.runRate, 15.43);
});

test("scoreboard includes extras but counts only legal deliveries in overs", () => {
  const score = { runs: 0, wickets: 0, legalBalls: 0 };
  for (const ball of [
    { totalRuns: 1, legal: false, wicket: null, delivery: "wide" },
    { totalRuns: 2, legal: false, wicket: null, delivery: "no-ball" },
    { totalRuns: 1, legal: true, wicket: null, delivery: "bye" },
    { totalRuns: 2, legal: true, wicket: null, delivery: "leg-bye" },
    { totalRuns: 0, legal: true, wicket: "bowled", delivery: "legal" },
  ]) {
    applyBallScore(score, ball);
  }
  const result = currentMatch({
    id: "demo", title: "Test", homeTeam: "India", awayTeam: "Australia",
    battingTeam: "India", bowlingTeam: "Australia", status: "LIVE", innings: 1,
    cycle: 1, ...score, nextSeq: 6, balls: [],
  });
  assert.equal(result.runs, 6);
  assert.equal(result.wickets, 1);
  assert.equal(result.legalBalls, 3);
  assert.equal(result.overs, "0.3");
  assert.equal(result.runRate, 12);
});

test("innings summaries always contain three recorded-data highlights", () => {
  const summary = inningsSummaryFor({
    battingTeam: "India",
    balls: [
      { cycle: 1, innings: 1, overNumber: 1, batter: "A. Sharma", bowler: "P. Cummins", batRuns: 4, totalRuns: 4, legal: true, wicket: null },
      { cycle: 1, innings: 1, overNumber: 1, batter: "A. Sharma", bowler: "P. Cummins", batRuns: 1, totalRuns: 1, legal: true, wicket: null },
      { cycle: 1, innings: 1, overNumber: 1, batter: "V. Kohli", bowler: "P. Cummins", batRuns: 0, totalRuns: 0, legal: true, wicket: "bowled" },
    ],
  }, 1, 1);
  assert.equal(summary.score, "5/1");
  assert.equal(summary.overs, "0.3");
  assert.equal(summary.highlights.length, 3);
  assert.match(summary.highlights[0], /A\. Sharma top-scored with 5 runs/);

  const extrasSummary = inningsSummaryFor({
    battingTeam: "India",
    balls: [
      { cycle: 1, innings: 1, overNumber: 1, batter: "A. Sharma", bowler: "P. Cummins", batRuns: 0, totalRuns: 1, legal: false, wicket: null },
      { cycle: 1, innings: 1, overNumber: 1, batter: "A. Sharma", bowler: "P. Cummins", batRuns: 0, totalRuns: 2, legal: true, wicket: null },
    ],
  }, 1, 1);
  assert.equal(extrasSummary.score, "3/0");
  assert.equal(extrasSummary.overs, "0.1");
  assert.equal(extrasSummary.highlights.length, 3);
});

test("chat blocks abuse and enforces the five-message window", async () => {
  const blocked = await post("/api/matches/demo/chat", fanToken, { text: "you are an idiot" });
  assert.equal(blocked.status, 422);
  const fan = await post("/api/auth/signup", null, {
    email: "chat-limits@example.test",
    name: "Chat Fan",
    password: "chat-pass-123",
  });
  assert.equal(fan.status, 201);
  for (let index = 0; index < 5; index += 1) {
    const message = await post("/api/matches/demo/chat", fan.body.token, { text: `Good ball ${index}` });
    assert.equal(message.status, 201);
  }
  const limited = await post("/api/matches/demo/chat", fan.body.token, { text: "One more" });
  assert.equal(limited.status, 429);
});

test("authentication routes throttle repeated attempts per client address", async () => {
  const throttleSystem = createSystem({ memory: true, simulator: false });
  try {
    const address = await throttleSystem.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/api/auth/login`;
    const statuses = [];
    for (let index = 0; index < 21; index += 1) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: `unknown-${index}@example.test`, password: "wrong-pass-123" }),
      });
      statuses.push(response.status);
    }
    assert.equal(statuses.filter((status) => status === 401).length, 20);
    assert.equal(statuses[20], 429);
  } finally {
    await throttleSystem.close();
  }
});
