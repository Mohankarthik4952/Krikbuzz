"use strict";

const CRICSCORE_URL = "https://api.cricapi.com/v1/cricScore";

function classifyStatus(providerStatus, statusText, startTime, now = Date.now()) {
  const status = String(providerStatus || "").toLowerCase();
  const description = String(statusText || "").toLowerCase();
  if (status.includes("result") || /\b(won|draw|abandoned|no result|match over|finished)\b/.test(description)) {
    return "COMPLETED";
  }
  if (status.includes("fixture") || status.includes("upcoming") || status.includes("schedule")) {
    return "UPCOMING";
  }
  if (status.includes("live") || status.includes("progress")) return "LIVE";
  const scheduledAt = Date.parse(startTime || "");
  if (Number.isFinite(scheduledAt) && scheduledAt > now) return "UPCOMING";
  return "UNKNOWN";
}

function mapCricketScoreMatch(item, fetchedAt = new Date().toISOString(), now = Date.now()) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const externalMatchId = typeof item.id === "string" || typeof item.id === "number"
    ? String(item.id).trim()
    : "";
  const homeTeam = typeof item.t1 === "string" ? item.t1.trim() : "";
  const awayTeam = typeof item.t2 === "string" ? item.t2.trim() : "";
  if (!externalMatchId || !homeTeam || !awayTeam) return null;

  const statusText = typeof item.status === "string" ? item.status.trim() : "";
  const startTime = typeof item.dateTimeGMT === "string" && Number.isFinite(Date.parse(item.dateTimeGMT))
    ? new Date(item.dateTimeGMT).toISOString()
    : null;
  const providerStatus = typeof item.ms === "string" ? item.ms : "";
  const scoreText = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
  const id = `cricketdata:${externalMatchId}`;

  return {
    id,
    provider: "cricketdata",
    externalMatchId,
    title: `${homeTeam} vs ${awayTeam}`,
    homeTeam,
    awayTeam,
    battingTeam: "",
    bowlingTeam: "",
    status: classifyStatus(providerStatus, statusText, startTime, now),
    innings: 1,
    cycle: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    nextSeq: 1,
    matchType: typeof item.matchType === "string" ? item.matchType.trim() : null,
    statusText: statusText || null,
    homeScore: scoreText(item.t1s),
    awayScore: scoreText(item.t2s),
    startTime,
    feedUpdatedAt: fetchedAt,
    balls: [],
    predictions: [],
    chat: [],
    summaries: [],
  };
}

async function fetchCricketScores({ apiKey, fetchImpl = fetch, signal }) {
  if (!apiKey) throw new Error("CRICKET_API_KEY is required when the cricket feed is enabled.");
  const url = new URL(CRICSCORE_URL);
  url.searchParams.set("apikey", apiKey);
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
    signal: signal || AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Cricket data provider returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (!payload || payload.status !== "success" || !Array.isArray(payload.data)) {
    throw new Error("Cricket data provider returned an invalid cricScore response.");
  }
  const fetchedAt = new Date().toISOString();
  return {
    matches: payload.data
      .map((item) => mapCricketScoreMatch(item, fetchedAt))
      .filter(Boolean),
    quota: payload.info && typeof payload.info === "object"
      ? {
        hitsToday: Number.isSafeInteger(payload.info.hitsToday) ? payload.info.hitsToday : null,
        hitsLimit: Number.isSafeInteger(payload.info.hitsLimit) ? payload.info.hitsLimit : null,
      }
      : { hitsToday: null, hitsLimit: null },
    fetchedAt,
  };
}

module.exports = { CRICSCORE_URL, classifyStatus, mapCricketScoreMatch, fetchCricketScores };
