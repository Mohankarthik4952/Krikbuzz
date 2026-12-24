const assert = require("node:assert/strict");
const test = require("node:test");
const WebSocket = require("ws");
const { createStore } = require("../database");
const { createSystem } = require("../server");
const { classifyStatus, fetchCricketScores, mapCricketScoreMatch } = require("../cricket-feed");

const sampleMatch = (overrides = {}) => ({
  id: "external-42",
  dateTimeGMT: "2026-12-24T10:00:00Z",
  matchType: "T20",
  status: "India need 20 runs",
  ms: "live",
  t1: "India",
  t2: "Australia",
  t1s: "180/4 (18.0)",
  t2s: "—",
  ...overrides,
});

test("cricScore maps only supplied match fields and classifies match lifecycle", () => {
  const mapped = mapCricketScoreMatch(sampleMatch(), "2026-12-24T12:00:00.000Z");
  assert.equal(mapped.id, "cricketdata:external-42");
  assert.equal(mapped.provider, "cricketdata");
  assert.equal(mapped.externalMatchId, "external-42");
  assert.equal(mapped.status, "LIVE");
  assert.equal(mapped.homeScore, "180/4 (18.0)");
  assert.equal(mapped.awayScore, "—");
  assert.equal(mapped.balls.length, 0);
  assert.equal(mapped.chat.length, 0);
  assert.equal(mapped.predictions.length, 0);
  assert.equal(mapped.statusText, "India need 20 runs");

  assert.equal(classifyStatus("fixture", "", "2026-12-25T10:00:00Z"), "UPCOMING");
  assert.equal(classifyStatus("result", "Australia won by 2 wickets", null), "COMPLETED");
  assert.equal(mapCricketScoreMatch({ id: "missing-team", t1: "India" }), null);
});

test("cricScore client requests the documented endpoint with the server-side key", async () => {
  let requestUrl;
  const result = await fetchCricketScores({
    apiKey: "mock-api-key",
    fetchImpl: async (url) => {
      requestUrl = url;
      return new Response(JSON.stringify({
        status: "success",
        data: [sampleMatch()],
        info: { hitsToday: 7, hitsLimit: 100 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  assert.equal(requestUrl.origin, "https://api.cricapi.com");
  assert.equal(requestUrl.pathname, "/v1/cricScore");
  assert.equal(requestUrl.searchParams.get("apikey"), "mock-api-key");
  assert.equal(result.quota.hitsToday, 7);
  assert.equal(result.quota.hitsLimit, 100);
  assert.equal(result.matches.length, 1);
});

test("cricScore failures are explicit and malformed match rows are ignored", async () => {
  await assert.rejects(
    fetchCricketScores({
      apiKey: "mock-api-key",
      fetchImpl: async () => new Response("{}", { status: 503 }),
    }),
    /HTTP 503/,
  );
  const result = await fetchCricketScores({
    apiKey: "mock-api-key",
    fetchImpl: async () => new Response(JSON.stringify({
      status: "success",
      data: [sampleMatch(), { id: "incomplete" }],
    }), { status: 200 }),
  });
  assert.equal(result.matches.length, 1);
});

test("provider match refreshes preserve chat and predictions and broadcast changed scores", async (context) => {
  const originalApiKey = process.env.CRICKET_API_KEY;
  process.env.CRICKET_API_KEY = "test-key-not-for-production";
  context.after(() => {
    if (originalApiKey === undefined) delete process.env.CRICKET_API_KEY;
    else process.env.CRICKET_API_KEY = originalApiKey;
  });

  let requests = 0;
  const existingMatch = mapCricketScoreMatch(sampleMatch(), "2026-12-24T11:00:00Z");
  existingMatch.chat = [{ id: "chat-1", userId: "user-1", name: "Fan", text: "Go!", timestamp: "2026-12-24T11:00:00Z" }];
  existingMatch.predictions = [{ id: "prediction-1", userId: "user-1", name: "Fan", cycle: 1, innings: 1, over: 1, bucket: "6-10" }];
  const store = {
    async load() {
      return { users: [], matches: [existingMatch] };
    },
    async persist() {},
    async getCricketFeedState() { return null; },
    async reserveCricketFeedRequest(_now, _interval, _limit) {
      requests += 1;
      return { allowed: true, state: { requestCount: requests } };
    },
    async recordCricketFeedResult() {},
    async updateCommentary() {},
    async healthCheck() {},
    async disconnect() {},
  };
  const system = createSystem({
    store,
    simulator: false,
    cricketFeedEnabled: true,
    cricketPollIntervalSeconds: 30,
    cricketFetch: async () => {
      const current = requests === 1
        ? sampleMatch({ t1s: "181/4 (18.1)" })
        : sampleMatch({ t1s: "182/4 (18.2)" });
      if (requests > 2) return new Response("provider unavailable", { status: 503 });
      return new Response(JSON.stringify({
        status: "success",
        data: [current],
        info: { hitsToday: requests, hitsLimit: 100 },
      }), { status: 200 });
    },
  });
  let socket;
  try {
    const address = await system.listen(0, "127.0.0.1");
    await system.pollCricketFeed();
    const matchId = "cricketdata:external-42";
    const apiUrl = `http://127.0.0.1:${address.port}/api/matches`;
    let response = await fetch(apiUrl);
    let payload = await response.json();
    assert.equal(payload.matches.find((match) => match.id === matchId).homeScore, "181/4 (18.1)");

    socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws?matchId=${encodeURIComponent(matchId)}&since=0`);
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const scoreMessage = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for provider score update.")), 2_000);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString());
        if (message.type === "score" && message.match.homeScore === "182/4 (18.2)") {
          clearTimeout(timeout);
          resolve(message);
        }
      });
    });
    await system.pollCricketFeed();
    const update = await scoreMessage;
    assert.equal(update.match.status, "LIVE");
    assert.equal(existingMatch.chat.length, 1);
    assert.equal(existingMatch.predictions.length, 1);

    const staleMessage = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for stale feed status.")), 2_000);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString());
        if (message.type === "feed-status" && message.feed.stale) {
          clearTimeout(timeout);
          resolve(message);
        }
      });
    });
    await system.pollCricketFeed();
    assert.equal((await staleMessage).feed.stale, true);
    response = await fetch(apiUrl);
    payload = await response.json();
    assert.equal(payload.feed.stale, true);
    assert.match(payload.feed.error, /last successful data/);
    assert.equal(payload.matches.find((match) => match.id === matchId).homeScore, "182/4 (18.2)");
  } finally {
    if (socket) socket.terminate();
    await system.close();
  }
});

test("feed quota and provider quota survive a service restart", async () => {
  const store = createStore({ memory: true });
  const now = new Date("2026-12-24T12:00:00Z");
  const first = await store.reserveCricketFeedRequest(now, 60_000, 2);
  assert.equal(first.allowed, true);
  await store.recordCricketFeedResult("2026-12-24T12:00:01Z", null, true);

  const restartedService = await store.reserveCricketFeedRequest(
    new Date("2026-12-24T12:01:00Z"),
    60_000,
    2,
  );
  assert.equal(restartedService.allowed, false);
  assert.equal(restartedService.reason, "provider-limit");

  const nextDay = await store.reserveCricketFeedRequest(
    new Date("2026-12-25T00:00:00Z"),
    60_000,
    2,
  );
  assert.equal(nextDay.allowed, true);
});
