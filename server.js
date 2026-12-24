require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");
const { WebSocket, WebSocketServer } = require("ws");
const { createStore } = require("./database");
const { fetchCricketScores } = require("./cricket-feed");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const CHAT_WINDOW_MS = 10_000;
const CHAT_LIMIT = 5;
const AUTH_WINDOW_MS = 60_000;
const AUTH_LIMIT = 20;
const SIMULATOR_INTERVAL_MS = 2_500;
const MAX_WS_BUFFERED_BYTES = 1_048_576;
const MAX_BODY_BYTES = 64 * 1024;
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};
const BATTERS = ["A. Sharma", "V. Kohli", "S. Iyer", "K. Rahul", "H. Pandya"];
const BOWLERS = ["P. Cummins", "M. Starc", "J. Hazlewood", "A. Zampa"];
const BLOCKED_CHAT_PATTERNS = [
  /\b(?:fuck(?:ing)?|shit|bitch|bastard|cunt|asshole|idiot|retard)\b/i,
  /\b(?:kill yourself|go die|rape)\b/i,
];

function makeInitialState(seedDemoMatch) {
  return {
    users: [],
    matches: seedDemoMatch ? [
      {
        id: "demo",
        title: "India vs Australia",
        homeTeam: "India",
        awayTeam: "Australia",
        battingTeam: "India",
        bowlingTeam: "Australia",
        status: "LIVE",
        innings: 1,
        cycle: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        nextSeq: 1,
        balls: [],
        predictions: [],
        chat: [],
        summaries: [],
      },
    ] : [],
  };
}

function publicUser(user) {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

function signToken(user, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: user.id, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7 }),
  ).toString("base64url");
  const content = `${header}.${payload}`;
  const signature = crypto.createHmac("sha256", secret).update(content).digest("base64url");
  return `${content}.${signature}`;
}

function verifyToken(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const content = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac("sha256", secret).update(content).digest();
  let actual;
  try {
    actual = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!payload.sub || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

function matchesSecret(candidate, expected) {
  if (typeof candidate !== "string" || !expected) return false;
  const actual = Buffer.from(candidate);
  const known = Buffer.from(expected);
  return actual.length === known.length && crypto.timingSafeEqual(actual, known);
}

function bucketIndex(bucket) {
  return { "0-5": 0, "6-10": 1, "11+": 2 }[bucket];
}

function runsBucket(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function oversText(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function currentMatch(match) {
  const runRate = match.legalBalls ? (match.runs * 6) / match.legalBalls : 0;
  return {
    id: match.id,
    title: match.title,
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    status: match.status,
    innings: match.innings,
    cycle: match.cycle,
    runs: match.runs,
    wickets: match.wickets,
    legalBalls: match.legalBalls,
    overs: oversText(match.legalBalls),
    runRate: Number(runRate.toFixed(2)),
    lastSeq: match.nextSeq - 1,
    provider: match.provider || null,
    externalMatchId: match.externalMatchId || null,
    matchType: match.matchType || null,
    statusText: match.statusText || null,
    homeScore: match.homeScore || null,
    awayScore: match.awayScore || null,
    startTime: match.startTime || null,
    updatedAt: match.feedUpdatedAt || [...match.balls].reverse().find(
      (ball) => ball.cycle === match.cycle && ball.innings === match.innings,
    )?.timestamp || match.updatedAt || null,
  };
}

function applyBallScore(match, ball) {
  match.runs += ball.totalRuns;
  match.wickets += ball.wicket ? 1 : 0;
  match.legalBalls += ball.legal ? 1 : 0;
}

function groundedAnswer(match, question) {
  const text = question.toLowerCase();
  const balls = match.balls.filter((ball) => ball.cycle === match.cycle);
  if (/top scorer|most runs|who.*scor/i.test(text)) {
    const scores = new Map();
    for (const ball of balls) {
      scores.set(ball.batter, (scores.get(ball.batter) || 0) + ball.batRuns);
    }
    if (!scores.size) return "I can't answer that from the match data currently stored.";
    const [name, runs] = [...scores.entries()].sort((a, b) => b[1] - a[1])[0];
    return `${name} is the top scorer with ${runs} runs in the recorded demo match.`;
  }
  if (/run rate|run-rate/i.test(text)) {
    const score = currentMatch(match);
    return `${score.battingTeam}'s current run rate is ${score.runRate} runs per over.`;
  }
  if (/how many (?:runs|run)|current score|score right now|scoreline/i.test(text)) {
    const score = currentMatch(match);
    return `${score.battingTeam} are ${score.runs}/${score.wickets} after ${score.overs} overs.`;
  }
  if (/how many wickets|wickets fallen|wicket count/i.test(text)) {
    return `${match.wickets} wickets have fallen in the current innings.`;
  }
  if (/how many sixes|number of sixes/i.test(text)) {
    const sixes = balls.filter((ball) => ball.batRuns === 6).length;
    return `${sixes} sixes are recorded in the match data.`;
  }
  if (/how many fours|number of fours/i.test(text)) {
    const fours = balls.filter((ball) => ball.batRuns === 4).length;
    return `${fours} fours are recorded in the match data.`;
  }
  if (/top bowler|most wickets/i.test(text)) {
    const wickets = new Map();
    for (const ball of balls) {
      if (ball.wicket && ball.wicket !== "run out") {
        wickets.set(ball.bowler, (wickets.get(ball.bowler) || 0) + 1);
      }
    }
    if (!wickets.size) return "No bowler wickets are recorded yet.";
    const [name, count] = [...wickets.entries()].sort((a, b) => b[1] - a[1])[0];
    return `${name} has taken ${count} wicket${count === 1 ? "" : "s"} in the recorded match data.`;
  }
  return "I can't answer that from the match data currently stored.";
}

function inningsSummaryFor(match, cycle, innings) {
  const balls = match.balls.filter((ball) => ball.cycle === cycle && ball.innings === innings);
  const batters = new Map();
  const bowlerWickets = new Map();
  const overRuns = new Map();
  let fours = 0;
  let sixes = 0;
  let wickets = 0;
  let runs = 0;
  let legalBalls = 0;
  for (const ball of balls) {
    batters.set(ball.batter, (batters.get(ball.batter) || 0) + ball.batRuns);
    overRuns.set(ball.overNumber, (overRuns.get(ball.overNumber) || 0) + ball.totalRuns);
    runs += ball.totalRuns;
    wickets += ball.wicket ? 1 : 0;
    legalBalls += ball.legal ? 1 : 0;
    fours += ball.batRuns === 4 ? 1 : 0;
    sixes += ball.batRuns === 6 ? 1 : 0;
    if (ball.wicket && ball.wicket !== "run out") {
      bowlerWickets.set(ball.bowler, (bowlerWickets.get(ball.bowler) || 0) + 1);
    }
  }
  const topBatter = [...batters.entries()].sort((a, b) => b[1] - a[1])[0];
  const topBowler = [...bowlerWickets.entries()].sort((a, b) => b[1] - a[1])[0];
  const mostProductiveOver = [...overRuns.entries()].sort((a, b) => b[1] - a[1])[0];
  const score = `${runs}/${wickets}`;
  const overs = oversText(legalBalls);
  const highlights = [
    topBatter ? `${topBatter[0]} top-scored with ${topBatter[1]} runs.` : "No batter runs were recorded.",
    `${fours} fours and ${sixes} sixes were recorded.`,
    topBowler
      ? `${topBowler[0]} took ${topBowler[1]} wicket${topBowler[1] === 1 ? "" : "s"}.`
      : mostProductiveOver
        ? `Over ${mostProductiveOver[0]} was the highest-scoring over with ${mostProductiveOver[1]} runs.`
        : `The innings ended after ${overs} overs.`,
  ];
  return {
    id: crypto.randomUUID(),
    cycle,
    innings,
    team: match.battingTeam,
    score,
    overs,
    summary: `${match.battingTeam} finished on ${score} in ${overs} overs.`,
    highlights,
    createdAt: new Date().toISOString(),
  };
}

function commentaryFor(ball) {
  if (ball.wicket) return `Wicket! ${ball.batter} is out (${ball.wicket}).`;
  if (ball.delivery === "wide") return "Wide; one extra run added.";
  if (ball.delivery === "no-ball") return `No-ball. ${ball.batter} scores ${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}.`;
  if (ball.delivery === "bye") return `${ball.totalRuns} bye run${ball.totalRuns === 1 ? "" : "s"} added.`;
  if (ball.delivery === "leg-bye") return `${ball.totalRuns} leg-bye run${ball.totalRuns === 1 ? "" : "s"} added.`;
  if (ball.batRuns === 6) return `Six! ${ball.batter} clears the boundary.`;
  if (ball.batRuns === 4) return `Four! ${ball.batter} finds the boundary.`;
  if (ball.totalRuns === 0) return `Dot ball. ${ball.batter} cannot find a run.`;
  return `${ball.batter} takes ${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}.`;
}

function makeBall(match) {
  const overNumber = Math.floor(match.legalBalls / 6) + 1;
  const ballInOver = (match.legalBalls % 6) + 1;
  const roll = Math.random();
  let batRuns = 0;
  let extras = 0;
  let delivery = "legal";
  let wicket = null;
  if (roll < 0.045) {
    delivery = "wide";
    extras = 1;
  } else if (roll < 0.075) {
    delivery = "no-ball";
    extras = 1;
    batRuns = Math.random() < 0.25 ? 4 : 0;
  } else if (roll < 0.095) {
    delivery = "bye";
    extras = 1;
  } else if (roll < 0.115) {
    delivery = "leg-bye";
    extras = 1;
  } else if (roll < 0.16) {
    wicket = "bowled";
  } else if (roll < 0.32) {
    batRuns = 0;
  } else if (roll < 0.56) {
    batRuns = 1;
  } else if (roll < 0.68) {
    batRuns = 2;
  } else if (roll < 0.75) {
    batRuns = 3;
  } else if (roll < 0.92) {
    batRuns = 4;
  } else {
    batRuns = 6;
  }
  const ball = {
    seq: match.nextSeq++,
    cycle: match.cycle,
    innings: match.innings,
    overNumber,
    ballInOver,
    over: `${overNumber - 1}.${ballInOver}`,
    batter: BATTERS[Math.floor(Math.random() * BATTERS.length)],
    bowler: BOWLERS[Math.floor(Math.random() * BOWLERS.length)],
    batRuns,
    extras,
    totalRuns: batRuns + extras,
    delivery,
    legal: delivery !== "wide" && delivery !== "no-ball",
    wicket,
    timestamp: new Date().toISOString(),
    commentary: "",
  };
  ball.commentary = commentaryFor(ball);
  return ball;
}

function scorePredictions(match, innings, overNumber) {
  const overRuns = match.balls
    .filter((ball) => ball.cycle === match.cycle && ball.innings === innings && ball.overNumber === overNumber)
    .reduce((sum, ball) => sum + ball.totalRuns, 0);
  const actual = bucketIndex(runsBucket(overRuns));
  for (const prediction of match.predictions) {
    if (prediction.cycle !== match.cycle || prediction.innings !== innings || prediction.over !== overNumber || prediction.scored) continue;
    const predicted = bucketIndex(prediction.bucket);
    prediction.points = predicted === actual ? 10 : Math.abs(predicted - actual) === 1 ? 3 : 0;
    prediction.scored = true;
    prediction.actualRuns = overRuns;
  }
}

function createSystem(options = {}) {
  const simulatorConfigured = (process.env.SIMULATOR_ENABLED || "").toLowerCase() === "true";
  const simulatorEnabled = options.simulator === undefined ? simulatorConfigured : options.simulator === true;
  const cricketFeedEnabled = options.cricketFeedEnabled === undefined
    ? (process.env.CRICKET_FEED_ENABLED || "").toLowerCase() === "true"
    : options.cricketFeedEnabled === true;
  const cricketApiKey = process.env.CRICKET_API_KEY || "";
  const cricketPollIntervalSeconds = Number(
    options.cricketPollIntervalSeconds ?? process.env.CRICKET_POLL_INTERVAL_SECONDS ?? 900,
  );
  const cricketDailyLimit = Number(options.cricketDailyLimit ?? process.env.CRICKET_FEED_DAILY_LIMIT ?? 100);
  if (cricketFeedEnabled && !cricketApiKey) {
    throw new Error("CRICKET_API_KEY must be set when CRICKET_FEED_ENABLED=true.");
  }
  if (cricketFeedEnabled && (!Number.isInteger(cricketPollIntervalSeconds) || cricketPollIntervalSeconds < 30 ||
    cricketPollIntervalSeconds > 86_400)) {
    throw new Error("CRICKET_POLL_INTERVAL_SECONDS must be an integer between 30 and 86400.");
  }
  if (cricketFeedEnabled && (!Number.isInteger(cricketDailyLimit) || cricketDailyLimit < 1)) {
    throw new Error("CRICKET_FEED_DAILY_LIMIT must be a positive integer.");
  }
  const seedDemoMatch = options.seedDemoMatch === undefined
    ? simulatorConfigured || options.simulator === true
    : options.seedDemoMatch === true;
  const store = options.store || createStore({ ...options, seedDemoMatch });
  const secret = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
  if (process.env.NODE_ENV === "production" && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
    throw new Error("JWT_SECRET must be set to at least 32 characters in production.");
  }
  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const adminBootstrapToken = process.env.ADMIN_BOOTSTRAP_TOKEN || "";
  if (process.env.NODE_ENV === "production" && adminEmail && adminBootstrapToken.length < 32) {
    throw new Error("ADMIN_BOOTSTRAP_TOKEN must be set to at least 32 characters when ADMIN_EMAIL is configured in production.");
  }
  const state = makeInitialState(seedDemoMatch);
  const feedStatus = {
    enabled: cricketFeedEnabled,
    lastUpdatedAt: null,
    stale: false,
    error: null,
    requestsToday: 0,
    dailyLimit: cricketFeedEnabled ? cricketDailyLimit : null,
  };
  const clients = new Map();
  const chatTimes = new Map();
  const authAttempts = new Map();
  const signupInFlight = new Set();
  const chatRateLimitCleanup = setInterval(() => {
    const now = Date.now();
    const cutoff = now - CHAT_WINDOW_MS;
    for (const [userId, timestamps] of chatTimes) {
      const active = timestamps.filter((timestamp) => timestamp > cutoff);
      if (active.length) chatTimes.set(userId, active);
      else chatTimes.delete(userId);
    }
    const authCutoff = now - AUTH_WINDOW_MS;
    for (const [address, timestamps] of authAttempts) {
      const active = timestamps.filter((timestamp) => timestamp > authCutoff);
      if (active.length) authAttempts.set(address, active);
      else authAttempts.delete(address);
    }
  }, CHAT_WINDOW_MS);
  chatRateLimitCleanup.unref();
  const httpServer = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      if (error.statusCode) {
        const message = error.statusCode === 503 ? "AI service is unavailable; try again shortly." : error.message;
        if (!response.headersSent) sendJson(response, error.statusCode, { error: message });
        return;
      }
      console.error("Request failed:", error);
      if (!response.headersSent) sendJson(response, 500, { error: "Internal server error" });
      else response.destroy(error);
    });
  });
  const websocketServer = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let simulator = null;
  let cricketFeedTimer = null;
  let cricketFeedPoll = null;
  let providerQuotaReached = false;
  let nextInningsTimer = null;
  let listening = false;
  let ballInFlight = false;
  let ballCommit = null;

  function persist() {
    if (ballInFlight && ballCommit) {
      return ballCommit.then(
        () => store.persist(state),
        () => store.persist(state),
      );
    }
    return store.persist(state);
  }

  function publish(matchId, payload) {
    const room = clients.get(matchId);
    if (!room) return;
    const serialized = JSON.stringify(payload);
    const messageBytes = Buffer.byteLength(serialized);
    for (const client of room) {
      const socket = client.socket;
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (client.replaying) {
        if (client.pendingBytes + messageBytes > MAX_WS_BUFFERED_BYTES) {
          socket.close(1013, "Replay is taking too long; reconnect to catch up.");
          continue;
        }
        client.pending.push(serialized);
        client.pendingBytes += messageBytes;
        continue;
      }
      if (socket.bufferedAmount + messageBytes > MAX_WS_BUFFERED_BYTES) {
        socket.close(1013, "Slow client; reconnect to replay missed balls.");
        continue;
      }
      socket.send(serialized, (error) => {
        if (error) console.error("Could not send WebSocket update:", error.message);
      });
    }
  }

  function findMatch(matchId) {
    return state.matches.find((match) => match.id === matchId);
  }

  function publicFeedStatus() {
    return { ...feedStatus };
  }

  function providerMatchSignature(match) {
    return JSON.stringify([
      match.title,
      match.homeTeam,
      match.awayTeam,
      match.status,
      match.matchType,
      match.statusText,
      match.homeScore,
      match.awayScore,
      match.startTime,
    ]);
  }

  async function pollCricketFeed() {
    if (!cricketFeedEnabled || providerQuotaReached) return false;
    if (cricketFeedPoll) return cricketFeedPoll;
    cricketFeedPoll = (async () => {
      const requestTime = new Date();
      const previousMatches = [];
      try {
        const reservation = await store.reserveCricketFeedRequest?.(
          requestTime,
          cricketPollIntervalSeconds * 1_000,
          cricketDailyLimit,
        );
        if (reservation && !reservation.allowed) {
          feedStatus.requestsToday = reservation.state.requestCount;
          if (reservation.reason === "daily-limit") providerQuotaReached = true;
          return false;
        }
        if (reservation) feedStatus.requestsToday = reservation.state.requestCount;

        const fetchScores = options.fetchCricketScores || fetchCricketScores;
        const result = await fetchScores({
          apiKey: cricketApiKey,
          fetchImpl: options.cricketFetch || fetch,
        });
        if (!result || !Array.isArray(result.matches)) {
          throw new Error("Cricket data provider returned an invalid cricScore response.");
        }
        const changedMatches = [];
        for (const incoming of result.matches) {
          if (!incoming || incoming.provider !== "cricketdata" || !incoming.externalMatchId) continue;
          let match = state.matches.find((item) =>
            item.provider === incoming.provider && item.externalMatchId === incoming.externalMatchId,
          );
          if (!match) {
            match = {
              ...incoming,
              balls: [],
              predictions: [],
              chat: [],
              summaries: [],
            };
            state.matches.push(match);
            previousMatches.push({ match, isNew: true });
            changedMatches.push(match);
            continue;
          }
          const before = providerMatchSignature(match);
          previousMatches.push({
            match,
            isNew: false,
            fields: {
              title: match.title,
              homeTeam: match.homeTeam,
              awayTeam: match.awayTeam,
              status: match.status,
              matchType: match.matchType,
              statusText: match.statusText,
              homeScore: match.homeScore,
              awayScore: match.awayScore,
              startTime: match.startTime,
              feedUpdatedAt: match.feedUpdatedAt,
            },
          });
          for (const field of [
            "title", "homeTeam", "awayTeam", "status", "matchType", "statusText",
            "homeScore", "awayScore", "startTime",
          ]) {
            match[field] = incoming[field];
          }
          match.feedUpdatedAt = result.fetchedAt || requestTime.toISOString();
          if (before !== providerMatchSignature(match)) changedMatches.push(match);
        }
        for (const match of state.matches) {
          if (match.provider === "cricketdata" && !match.feedUpdatedAt) {
            match.feedUpdatedAt = result.fetchedAt || requestTime.toISOString();
          }
        }
        await persist();
        feedStatus.lastUpdatedAt = result.fetchedAt || requestTime.toISOString();
        feedStatus.error = null;
        feedStatus.stale = false;
        if (result.quota && Number.isSafeInteger(result.quota.hitsToday)) {
          feedStatus.requestsToday = Math.max(feedStatus.requestsToday, result.quota.hitsToday);
          if (Number.isSafeInteger(result.quota.hitsLimit) && result.quota.hitsLimit > 0) {
            feedStatus.dailyLimit = Math.min(cricketDailyLimit, result.quota.hitsLimit);
            providerQuotaReached = result.quota.hitsToday >= result.quota.hitsLimit;
          }
        }
        await store.recordCricketFeedResult?.(feedStatus.lastUpdatedAt, null, providerQuotaReached);
        for (const match of changedMatches) {
          publish(match.id, { type: "score", match: currentMatch(match) });
        }
        for (const match of state.matches) {
          if (match.provider === "cricketdata") {
            publish(match.id, { type: "feed-status", feed: publicFeedStatus() });
          }
        }
        return true;
      } catch (error) {
        for (const previous of previousMatches) {
          if (previous.isNew) {
            state.matches = state.matches.filter((match) => match !== previous.match);
          } else {
            Object.assign(previous.match, previous.fields);
          }
        }
        const message = error && error.message === "CRICKET_API_KEY is required when the cricket feed is enabled."
          ? error.message
          : "Cricket data feed request failed; showing the last successful data.";
        console.error(message, error && error.message);
        feedStatus.error = message;
        feedStatus.stale = true;
        try {
          await store.recordCricketFeedResult?.(null, message);
        } catch (statusError) {
          console.error("Could not persist cricket feed error state:", statusError.message);
        }
        for (const match of state.matches) {
          if (match.provider === "cricketdata") {
            publish(match.id, { type: "feed-status", feed: publicFeedStatus() });
          }
        }
        return false;
      }
    })();
    try {
      return await cricketFeedPoll;
    } finally {
      cricketFeedPoll = null;
    }
  }

  function authRateLimited(request) {
    const address = request.socket.remoteAddress || "unknown";
    const now = Date.now();
    const attempts = (authAttempts.get(address) || []).filter((timestamp) => now - timestamp < AUTH_WINDOW_MS);
    if (attempts.length >= AUTH_LIMIT) {
      authAttempts.set(address, attempts);
      return true;
    }
    attempts.push(now);
    authAttempts.set(address, attempts);
    return false;
  }

  async function getBallsSince(match, since, through = Number.MAX_SAFE_INTEGER) {
    const stored = await store.getBallsSince?.(match.id, since, through);
    if (stored) return stored;
    return match.balls
      .filter((ball) => ball.seq > since && ball.seq <= through)
      .sort((left, right) => left.seq - right.seq);
  }

  async function addBall(match) {
    if (match.status !== "LIVE") return null;
    if (ballInFlight) throw new Error("A delivery is already being committed.");
    ballInFlight = true;
    const previous = {
      nextSeq: match.nextSeq,
      runs: match.runs,
      wickets: match.wickets,
      legalBalls: match.legalBalls,
      status: match.status,
    };
    const ball = makeBall(match);
    match.balls.push(ball);
    applyBallScore(match, ball);
    const inningsComplete = match.wickets >= 10 || match.legalBalls >= 120;
    const closesOver = (ball.legal && match.legalBalls % 6 === 0) || inningsComplete;
    const predictionSnapshot = closesOver
      ? match.predictions
        .filter((prediction) => prediction.cycle === ball.cycle && prediction.innings === ball.innings && prediction.over === ball.overNumber)
        .map((prediction) => ({
          prediction,
          points: prediction.points,
          scored: prediction.scored,
          actualRuns: prediction.actualRuns,
        }))
      : [];
    let summary = null;
    if (closesOver) {
      scorePredictions(match, ball.innings, ball.overNumber);
      if (inningsComplete) {
        match.status = "BREAK";
        summary = inningsSummaryFor(match, ball.cycle, ball.innings);
        match.summaries.push(summary);
      }
    }

    try {
      ballCommit = store.persist(state);
      await ballCommit;
    } catch (error) {
      Object.assign(match, previous);
      match.balls.pop();
      for (const saved of predictionSnapshot) {
        saved.prediction.points = saved.points;
        saved.prediction.scored = saved.scored;
        saved.prediction.actualRuns = saved.actualRuns;
      }
      if (summary) match.summaries.pop();
      ballInFlight = false;
      ballCommit = null;
      throw error;
    }

    ballInFlight = false;
    ballCommit = null;
    publish(match.id, { type: "ball", ...ball });
    if (inningsComplete) {
      publish(match.id, { type: "score", match: currentMatch(match) });
      publish(match.id, { type: "summary", summary });
      if (process.env.AI_API_KEY && process.env.AI_API_URL) {
        requestAiSummary(
          summary,
          match.balls.filter((item) => item.cycle === ball.cycle && item.innings === ball.innings),
        ).then(async (result) => {
          summary.summary = result.summary;
          summary.highlights = result.highlights;
          await persist();
          publish(match.id, { type: "summary", summary });
        }).catch((error) => console.error("AI innings summary failed; using grounded fallback:", error.message));
      }
      scheduleNextInnings(match);
    }
    if (process.env.AI_API_KEY && process.env.AI_API_URL) {
      requestAiCommentary(ball).then(async (commentary) => {
        if (commentary) {
          ball.commentary = commentary;
          await store.updateCommentary(match.id, ball.seq, commentary);
          publish(match.id, { type: "commentary", seq: ball.seq, commentary });
        }
      }).catch((error) => console.error("AI commentary failed; using grounded fallback:", error.message));
    }
    return ball;
  }

  function scheduleNextInnings(match, delay = 2_000) {
    if (nextInningsTimer) return;
    nextInningsTimer = setTimeout(async () => {
      nextInningsTimer = null;
      const previous = {
        innings: match.innings,
        cycle: match.cycle,
        battingTeam: match.battingTeam,
        bowlingTeam: match.bowlingTeam,
        runs: match.runs,
        wickets: match.wickets,
        legalBalls: match.legalBalls,
        status: match.status,
      };
      if (match.innings === 1) {
        match.innings = 2;
        [match.battingTeam, match.bowlingTeam] = [match.bowlingTeam, match.battingTeam];
      } else {
        match.innings = 1;
        match.cycle += 1;
        match.battingTeam = match.homeTeam;
        match.bowlingTeam = match.awayTeam;
      }
      match.runs = 0;
      match.wickets = 0;
      match.legalBalls = 0;
      match.status = "LIVE";
      try {
        await persist();
        publish(match.id, { type: "score", match: currentMatch(match) });
      } catch (error) {
        Object.assign(match, previous);
        console.error("Could not persist innings change:", error);
        scheduleNextInnings(match, 1_000);
      }
    }, delay);
  }

  async function handleRequest(request, response) {
    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const pathname = requestUrl.pathname;
    if (request.method === "POST" && (pathname === "/api/auth/signup" || pathname === "/api/auth/login") &&
      authRateLimited(request)) {
      return sendJson(response, 429, { error: "Too many authentication attempts. Try again in a minute." });
    }
    if (request.method === "GET" && pathname === "/api/health") {
      await store.healthCheck();
      return sendJson(response, 200, { status: "ok" });
    }
    if (request.method === "POST" && pathname === "/api/auth/signup") {
      const body = await readBody(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name || name.length > 60 || password.length < 8 || password.length > 128) {
        return sendJson(response, 400, { error: "Enter a valid email, a name, and a password between 8 and 128 characters." });
      }
      if (process.env.NODE_ENV === "production" && email === adminEmail &&
        !matchesSecret(request.headers["x-admin-bootstrap-token"], adminBootstrapToken)) {
        return sendJson(response, 403, { error: "Admin registration requires the configured bootstrap token." });
      }
      if (state.users.some((user) => user.email === email) || signupInFlight.has(email)) {
        return sendJson(response, 409, { error: "An account with that email already exists." });
      }
      signupInFlight.add(email);
      try {
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = await hashPassword(password, salt);
        if (state.users.some((user) => user.email === email)) {
          return sendJson(response, 409, { error: "An account with that email already exists." });
        }
        const user = {
          id: crypto.randomUUID(),
          email,
          name,
          role: adminEmail && email === adminEmail ? "admin" : "fan",
          salt,
          passwordHash,
          createdAt: new Date().toISOString(),
        };
        state.users.push(user);
        try {
          await persist();
        } catch (error) {
          state.users = state.users.filter((item) => item.id !== user.id);
          throw error;
        }
        return sendJson(response, 201, { token: signToken(user, secret), user: publicUser(user) });
      } finally {
        signupInFlight.delete(email);
      }
    }
    if (request.method === "POST" && pathname === "/api/auth/login") {
      const body = await readBody(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length > 128) {
        return sendJson(response, 401, { error: "Email or password is incorrect." });
      }
      const user = state.users.find((item) => item.email === email);
      if (!user || !(await verifyPassword(password, user.salt, user.passwordHash))) {
        return sendJson(response, 401, { error: "Email or password is incorrect." });
      }
      return sendJson(response, 200, { token: signToken(user, secret), user: publicUser(user) });
    }
    if (request.method === "GET" && pathname === "/api/matches") {
      return sendJson(response, 200, { matches: state.matches.map(currentMatch), feed: publicFeedStatus() });
    }
    if (request.method === "POST" && pathname === "/api/matches") {
      const user = authenticate(request);
      if (!user) return sendJson(response, 401, { error: "Sign in as an administrator to create a match." });
      if (user.role !== "admin") return sendJson(response, 403, { error: "Admin role required." });

      const body = await readBody(request);
      const homeTeam = typeof body.homeTeam === "string" ? body.homeTeam.trim() : "";
      const awayTeam = typeof body.awayTeam === "string" ? body.awayTeam.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const matchType = typeof body.format === "string" ? body.format.trim().toUpperCase() : "";
      const status = typeof body.status === "string" ? body.status.trim().toUpperCase() : "";
      const startTime = typeof body.startTime === "string" ? new Date(body.startTime) : null;
      if (!homeTeam || homeTeam.length > 60 || !awayTeam || awayTeam.length > 60 ||
        homeTeam.toLowerCase() === awayTeam.toLowerCase()) {
        return sendJson(response, 400, { error: "Enter two different team names, each 1 to 60 characters." });
      }
      if (!title || title.length > 120) {
        return sendJson(response, 400, { error: "Enter a match title between 1 and 120 characters." });
      }
      if (!["T10", "T20", "ODI", "TEST"].includes(matchType)) {
        return sendJson(response, 400, { error: "Choose a supported match format: T10, T20, ODI, or Test." });
      }
      if (!(startTime instanceof Date) || !Number.isFinite(startTime.getTime())) {
        return sendJson(response, 400, { error: "Enter a valid match start time." });
      }
      if (status !== "UPCOMING" && status !== "LIVE") {
        return sendJson(response, 400, { error: "Match status must be upcoming or live." });
      }

      const match = {
        id: crypto.randomUUID(),
        title,
        homeTeam,
        awayTeam,
        battingTeam: status === "LIVE" ? homeTeam : "",
        bowlingTeam: status === "LIVE" ? awayTeam : "",
        status,
        innings: 1,
        cycle: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        nextSeq: 1,
        provider: null,
        externalMatchId: null,
        matchType,
        statusText: null,
        homeScore: null,
        awayScore: null,
        startTime: startTime.toISOString(),
        feedUpdatedAt: null,
        balls: [],
        predictions: [],
        chat: [],
        summaries: [],
      };
      state.matches.push(match);
      try {
        await persist();
      } catch (error) {
        state.matches = state.matches.filter((item) => item !== match);
        throw error;
      }
      return sendJson(response, 201, { match: currentMatch(match) });
    }

    const ballsMatch = pathname.match(/^\/api\/matches\/([^/]+)\/balls$/);
    if (request.method === "GET" && ballsMatch) {
      const match = findMatch(decodeURIComponent(ballsMatch[1]));
      if (!match) return sendJson(response, 404, { error: "Match not found." });
      const since = Number(requestUrl.searchParams.get("since") || 0);
      if (!Number.isSafeInteger(since) || since < 0) return sendJson(response, 400, { error: "since must be a non-negative integer." });
      return sendJson(response, 200, { balls: await getBallsSince(match, since) });
    }

    const leaderboardMatch = pathname.match(/^\/api\/matches\/([^/]+)\/leaderboard$/);
    if (request.method === "GET" && leaderboardMatch) {
      const match = findMatch(decodeURIComponent(leaderboardMatch[1]));
      if (!match) return sendJson(response, 404, { error: "Match not found." });
      const rows = new Map();
      for (const prediction of match.predictions) {
        const row = rows.get(prediction.userId) || { userId: prediction.userId, name: prediction.name, points: 0, predictions: 0 };
        row.points += prediction.points || 0;
        row.predictions += 1;
        rows.set(prediction.userId, row);
      }
      return sendJson(response, 200, { leaderboard: [...rows.values()].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)) });
    }

    const summariesMatch = pathname.match(/^\/api\/matches\/([^/]+)\/summaries$/);
    if (request.method === "GET" && summariesMatch) {
      const match = findMatch(decodeURIComponent(summariesMatch[1]));
      if (!match) return sendJson(response, 404, { error: "Match not found." });
      return sendJson(response, 200, { summaries: match.summaries });
    }

    const matchRoute = pathname.match(/^\/api\/matches\/([^/]+)\/(predictions|chat|ask|simulate)$/);
    if (request.method === "POST" && matchRoute) {
      const match = findMatch(decodeURIComponent(matchRoute[1]));
      if (!match) return sendJson(response, 404, { error: "Match not found." });
      const user = authenticate(request);
      const action = matchRoute[2];
      if (!user && action !== "ask") return sendJson(response, 401, { error: "Sign in to continue." });
      const body = await readBody(request);
      if (action === "predictions") {
        if (match.provider) {
          return sendJson(response, 409, { error: "Predictions need delivery-level data, which this provider feed does not supply." });
        }
        const innings = Number(body.innings);
        const over = Number(body.over);
        if (match.status !== "LIVE") return sendJson(response, 409, { error: "Predictions are paused during the innings break." });
        if (!Number.isInteger(innings) || innings !== match.innings || !Number.isInteger(over) || over < 1 ||
          !["0-5", "6-10", "11+"].includes(body.bucket)) {
          return sendJson(response, 400, { error: "Choose a valid bucket for the current innings and next over." });
        }
        const expectedOver = Math.floor(match.legalBalls / 6) + 1;
        const currentOverStarted = match.balls.some(
          (ball) => ball.cycle === match.cycle && ball.innings === match.innings && ball.overNumber === expectedOver,
        );
        const nextOver = currentOverStarted ? expectedOver + 1 : expectedOver;
        if (over !== nextOver) return sendJson(response, 409, { error: `Predictions are open only for over ${nextOver}.` });
        if (match.predictions.some((item) => item.userId === user.id && item.cycle === match.cycle && item.innings === innings && item.over === over)) {
          return sendJson(response, 409, { error: "You already predicted this over." });
        }
        const prediction = {
          id: crypto.randomUUID(),
          userId: user.id,
          name: user.name,
          cycle: match.cycle,
          innings,
          over,
          bucket: body.bucket,
          points: 0,
          scored: false,
          createdAt: new Date().toISOString(),
        };
        match.predictions.push(prediction);
        await persist();
        return sendJson(response, 201, { prediction });
      }
      if (action === "chat") {
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text || text.length > 500) return sendJson(response, 400, { error: "Chat text must be between 1 and 500 characters." });
        const now = Date.now();
        const sent = (chatTimes.get(user.id) || []).filter((timestamp) => now - timestamp < CHAT_WINDOW_MS);
        if (sent.length >= CHAT_LIMIT) return sendJson(response, 429, { error: "Slow down: you can send 5 messages every 10 seconds." });
        sent.push(now);
        chatTimes.set(user.id, sent);
        if (await isChatBlocked(text)) {
          return sendJson(response, 422, { error: "That message was blocked by chat moderation." });
        }
        const message = {
          id: crypto.randomUUID(),
          userId: user.id,
          name: user.name,
          text,
          timestamp: new Date(now).toISOString(),
        };
        match.chat.push(message);
        if (match.chat.length > 500) match.chat.splice(0, match.chat.length - 500);
        await persist();
        publish(match.id, { type: "chat", message });
        return sendJson(response, 201, { message });
      }
      if (action === "ask") {
        if (match.provider) {
          return sendJson(response, 409, { error: "This provider supplies match scores only; no delivery-level facts are available." });
        }
        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (!question || question.length > 500) return sendJson(response, 400, { error: "Ask a question between 1 and 500 characters." });
        return sendJson(response, 200, { answer: await answerQuestion(match, question) });
      }
      if (action === "simulate") {
        if (user.role !== "admin") return sendJson(response, 403, { error: "Admin role required." });
        if (match.provider) return sendJson(response, 409, { error: "Provider matches cannot be simulated." });
        if (match.status !== "LIVE") return sendJson(response, 409, { error: "The match is between innings." });
        if (ballInFlight) return sendJson(response, 409, { error: "A delivery is already being committed." });
        const ball = await addBall(match);
        return sendJson(response, 201, { ball });
      }
    }

    if (request.method === "GET" && pathname.startsWith("/api/")) {
      return sendJson(response, 404, { error: "API route not found." });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return sendJson(response, 404, { error: "Route not found." });
    }
    if (pathname === "/matches" || /^\/matches\/[^/]+\/?$/.test(pathname) || pathname === "/account") {
      return serveStatic("/index.html", request.method, response);
    }
    return serveStatic(pathname, request.method, response);
  }

  function authenticate(request) {
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || "");
    if (!match) return null;
    const userId = verifyToken(match[1], secret);
    return state.users.find((user) => user.id === userId) || null;
  }

  async function isChatBlocked(text) {
    if (BLOCKED_CHAT_PATTERNS.some((pattern) => pattern.test(text))) return true;
    if (!process.env.AI_API_KEY || !process.env.AI_API_URL) return false;
    try {
      const result = await callAi(
        "You moderate live cricket fan chat. Flag harassment, threats, hate, sexual violence, and targeted abuse. Return only JSON: {\"blocked\":true} or {\"blocked\":false}.",
        text,
        0,
      );
      const parsed = JSON.parse(result);
      if (typeof parsed.blocked !== "boolean") throw new Error("AI moderation returned an invalid decision.");
      return parsed.blocked;
    } catch (error) {
      error.statusCode = 503;
      throw error;
    }
  }

  async function answerQuestion(match, question) {
    if (!process.env.AI_API_KEY || !process.env.AI_API_URL) {
      return groundedAnswer(match, question);
    }
    const locallyRecognized = groundedAnswer(match, question);
    if (!locallyRecognized.startsWith("I can't answer")) return locallyRecognized;
    try {
      const result = await callAi(
        'Classify the cricket-match question as exactly one of these intents: top_scorer, run_rate, score, wickets, sixes, fours, top_bowler, unknown. Return only JSON like {"intent":"score"}. Use unknown if the question is not asking one of those facts.',
        question,
        0,
      );
      const parsed = JSON.parse(result);
      const prompts = {
        top_scorer: "Who is the top scorer?",
        run_rate: "What is the run rate?",
        score: "What is the current score?",
        wickets: "How many wickets have fallen?",
        sixes: "How many sixes?",
        fours: "How many fours?",
        top_bowler: "Who is the top bowler?",
      };
      return prompts[parsed.intent]
        ? groundedAnswer(match, prompts[parsed.intent])
        : "I can't answer that from the match data currently stored.";
    } catch (error) {
      error.statusCode = 503;
      throw error;
    }
  }

  async function requestAiCommentary(ball) {
    const data = JSON.stringify({
      batter: ball.batter,
      bowler: ball.bowler,
      runs: ball.totalRuns,
      batRuns: ball.batRuns,
      extras: ball.extras,
      wicket: ball.wicket,
      delivery: ball.delivery,
    });
    const commentary = await callAi(
      "Write one short cricket commentary line using only the supplied delivery facts. Never add a shot direction, field placement, player history, or any other detail not present. Return plain text only, at most 140 characters.",
      data,
      0.3,
    );
    return commentary.replace(/^["']|["']$/g, "").trim().slice(0, 140) || null;
  }

  async function requestAiSummary(summary, balls) {
    const facts = {
      team: summary.team,
      score: summary.score,
      overs: summary.overs,
      deliveries: balls.map((ball) => ({
        batter: ball.batter,
        bowler: ball.bowler,
        batRuns: ball.batRuns,
        extras: ball.extras,
        totalRuns: ball.totalRuns,
        wicket: ball.wicket,
      })),
    };
    const result = await callAi(
      'Summarize this completed cricket innings. Use only these facts. Return only JSON with a concise "summary" and exactly three short factual strings in "highlights". Never add a statistic not derivable from the supplied deliveries.',
      JSON.stringify(facts),
      0.2,
    );
    const parsed = JSON.parse(result);
    if (typeof parsed.summary !== "string" || !Array.isArray(parsed.highlights) ||
      parsed.highlights.length !== 3 || parsed.highlights.some((item) => typeof item !== "string" || item.length > 200)) {
      throw new Error("AI innings summary returned an invalid format.");
    }
    return {
      summary: parsed.summary.slice(0, 500),
      highlights: parsed.highlights.map((item) => item.trim()),
    };
  }

  async function callAi(systemPrompt, input, temperature) {
    const response = await fetch(process.env.AI_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.AI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.AI_MODEL || "llama-3.1-8b-instant",
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: input }],
        temperature,
      }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) throw new Error(`AI provider returned HTTP ${response.status}.`);
    const payload = await response.json();
    const content = payload.choices && payload.choices[0] && payload.choices[0].message &&
      payload.choices[0].message.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("AI provider returned no message.");
    return content.trim();
  }

  async function load() {
    const stored = await store.load();
    if (stored) Object.assign(state, stored);
    if (cricketFeedEnabled) {
      const savedFeedState = await store.getCricketFeedState?.();
      if (savedFeedState) {
        feedStatus.lastUpdatedAt = savedFeedState.lastUpdatedAt || null;
        feedStatus.error = savedFeedState.lastError || null;
        feedStatus.stale = Boolean(savedFeedState.lastError);
        feedStatus.requestsToday = savedFeedState.requestDate === new Date().toISOString().slice(0, 10)
          ? savedFeedState.requestCount
          : 0;
        providerQuotaReached = Boolean(savedFeedState.quotaReached) &&
          savedFeedState.requestDate === new Date().toISOString().slice(0, 10);
      }
    }
  }

  async function listen(port = Number(process.env.PORT) || 3000, host = process.env.HOST || "0.0.0.0") {
    if (listening) throw new Error("The server is already listening.");
    await load();
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, host, resolve);
    });
    listening = true;
    httpServer.removeAllListeners("error");
    const match = findMatch("demo");
    if (simulatorEnabled && match && match.status === "BREAK") scheduleNextInnings(match);
    if (simulatorEnabled) {
      simulator = setInterval(() => {
        const match = findMatch("demo");
        if (match && !ballInFlight) {
          addBall(match).catch((error) => console.error("Could not commit simulated delivery:", error));
        }
      }, SIMULATOR_INTERVAL_MS);
      simulator.unref();
    }
    if (cricketFeedEnabled) {
      pollCricketFeed().catch((error) => console.error("Could not poll cricket data feed:", error));
      cricketFeedTimer = setInterval(() => {
        pollCricketFeed().catch((error) => console.error("Could not poll cricket data feed:", error));
      }, options.cricketPollIntervalMs || cricketPollIntervalSeconds * 1_000);
      cricketFeedTimer.unref();
    }
    return httpServer.address();
  }

  async function close() {
    if (simulator) clearInterval(simulator);
    if (cricketFeedTimer) clearInterval(cricketFeedTimer);
    if (nextInningsTimer) clearTimeout(nextInningsTimer);
    clearInterval(chatRateLimitCleanup);
    for (const room of clients.values()) {
      for (const client of room) client.socket.terminate();
    }
    websocketServer.close();
    let closeError = null;
    try {
      await persist();
    } catch (error) {
      closeError = error;
    }
    if (listening) {
      try {
        await new Promise((resolve, reject) => {
          httpServer.close((error) => (error ? reject(error) : resolve()));
        });
      } catch (error) {
        if (!closeError) closeError = error;
      }
      listening = false;
    }
    try {
      await store.disconnect();
    } catch (error) {
      if (!closeError) closeError = error;
    }
    if (closeError) throw closeError;
  }

  httpServer.on("upgrade", (request, socket, head) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (requestUrl.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    const matchId = requestUrl.searchParams.get("matchId");
    const match = matchId && findMatch(matchId);
    const sinceText = requestUrl.searchParams.get("since") || "0";
    const since = Number(sinceText);
    if (!match || !Number.isSafeInteger(since) || since < 0) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const completeUpgrade = () => {
      if (socket.destroyed) return;
      websocketServer.handleUpgrade(request, socket, head, (client) => {
        websocketServer.emit("connection", client, request, matchId, since);
      });
    };
    if (ballInFlight && ballCommit) ballCommit.then(completeUpgrade, completeUpgrade);
    else completeUpgrade();
  });

  websocketServer.on("connection", (socket, _request, matchId, since) => {
    if (!clients.has(matchId)) clients.set(matchId, new Set());
    const room = clients.get(matchId);
    const match = findMatch(matchId);
    const client = { socket, replaying: true, pending: [], pendingBytes: 0 };
    const chatHistory = match.chat.slice(-100);
    const highWater = match.nextSeq - 1;
    room.add(client);
    socket.on("close", () => {
      room.delete(client);
      if (!room.size) clients.delete(matchId);
    });
    socket.on("error", (error) => console.error("WebSocket client error:", error.message));

    async function replay() {
      const sentChatIds = new Set();
      let lastSentSeq = since;
      const send = (serialized) => {
        if (socket.readyState !== WebSocket.OPEN) return false;
        const size = Buffer.byteLength(serialized);
        if (socket.bufferedAmount + size > MAX_WS_BUFFERED_BYTES) {
          socket.close(1013, "Slow client; reconnect to replay missed balls.");
          return false;
        }
        socket.send(serialized, (error) => {
          if (error) console.error("Could not send WebSocket replay:", error.message);
        });
        return true;
      };

      const balls = await getBallsSince(match, since, highWater);
      for (const ball of balls) {
        if (!send(JSON.stringify({ type: "ball", ...ball }))) return;
        lastSentSeq = ball.seq;
      }
      for (const message of chatHistory) {
        if (!send(JSON.stringify({ type: "chat", message }))) return;
        sentChatIds.add(message.id);
      }
      while (client.pending.length && socket.readyState === WebSocket.OPEN) {
        const pending = client.pending;
        client.pending = [];
        client.pendingBytes = 0;
        for (const serialized of pending) {
          const message = JSON.parse(serialized);
          if (message.type === "ball") {
            if (message.seq <= lastSentSeq) continue;
            lastSentSeq = message.seq;
          } else if (message.type === "chat" && sentChatIds.has(message.message.id)) {
            continue;
          } else if (message.type === "chat") {
            sentChatIds.add(message.message.id);
          }
          if (!send(serialized)) return;
        }
      }
      client.replaying = false;
    }

    replay().catch((error) => {
      console.error("Could not replay WebSocket history:", error);
      if (socket.readyState === WebSocket.OPEN) socket.close(1011, "Could not replay match history.");
    });
  });

  return { listen, close, state, addBall, pollCricketFeed, httpServer };
}

function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey.toString("hex"));
    });
  });
}

async function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = Buffer.from(await hashPassword(password, salt), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Body must be a JSON object.");
    return body;
  } catch (error) {
    error.statusCode = 400;
    throw error;
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  response.end(JSON.stringify(data));
}

async function serveStatic(pathname, method, response) {
  let filePath;
  try {
    const decoded = decodeURIComponent(pathname);
    const candidate = path.resolve(PUBLIC_DIR, `.${decoded === "/" ? "/index.html" : decoded}`);
    if (candidate !== PUBLIC_DIR && !candidate.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
      return sendJson(response, 400, { error: "Invalid path." });
    }
    filePath = candidate;
    const file = await fs.readFile(filePath);
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
    };
    const extension = path.extname(filePath);
    response.writeHead(200, {
      "Content-Type": contentTypes[extension] || "application/octet-stream",
      "Cache-Control": [".html", ".js", ".css"].includes(extension) ? "no-cache" : "public, max-age=3600",
      ...SECURITY_HEADERS,
    });
    response.end(method === "HEAD" ? undefined : file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") {
      return sendJson(response, 404, { error: "Page not found." });
    }
    throw error;
  }
}

if (require.main === module) {
  const system = createSystem();
  system.listen().then(({ port, address }) => {
    console.log(`Krikbuzz Live listening on http://${address}:${port}`);
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => {
        system.close().then(() => {
          process.exitCode = 0;
        }).catch((error) => {
          console.error("Could not shut down cleanly:", error);
          process.exitCode = 1;
        });
      });
    }
  }).catch((error) => {
    console.error("Could not start Krikbuzz Live:", error);
    system.close().catch((closeError) => console.error("Could not close database after startup failure:", closeError));
    process.exitCode = 1;
  });
}

module.exports = {
  createSystem,
  groundedAnswer,
  currentMatch,
  applyBallScore,
  inningsSummaryFor,
  runsBucket,
  scorePredictions,
};
