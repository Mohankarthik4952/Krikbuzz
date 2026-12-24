const { PrismaClient } = require("@prisma/client");

function createStore(options = {}) {
  if (options.memory) {
    let cricketFeedState = null;
    return {
      async load() {},
      async persist() {},
      async getCricketFeedState() {
        return cricketFeedState && { ...cricketFeedState };
      },
      async reserveCricketFeedRequest(now, intervalMs, dailyLimit) {
        const requestDate = now.toISOString().slice(0, 10);
        const requestCount = cricketFeedState && cricketFeedState.requestDate === requestDate
          ? cricketFeedState.requestCount
          : 0;
        const current = {
          lastUpdatedAt: cricketFeedState && cricketFeedState.lastUpdatedAt,
          lastError: cricketFeedState && cricketFeedState.lastError,
          requestDate,
          requestCount,
          quotaReached: cricketFeedState && cricketFeedState.requestDate === requestDate
            ? cricketFeedState.quotaReached
            : false,
        };
        if (current.quotaReached) {
          return { allowed: false, reason: "provider-limit", state: current };
        }
        if (requestCount >= dailyLimit) return { allowed: false, reason: "daily-limit", state: current };
        const lastRequestedAt = cricketFeedState && cricketFeedState.lastRequestedAt;
        if (lastRequestedAt && now.getTime() - Date.parse(lastRequestedAt) < intervalMs) {
          return { allowed: false, reason: "interval", state: current };
        }
        cricketFeedState = {
          ...current,
          lastRequestedAt: now.toISOString(),
          requestCount: requestCount + 1,
        };
        return { allowed: true, state: { ...cricketFeedState } };
      },
      async recordCricketFeedResult(lastUpdatedAt, lastError, quotaReached = false) {
        cricketFeedState = {
          ...(cricketFeedState || {}),
          lastUpdatedAt: lastUpdatedAt || cricketFeedState?.lastUpdatedAt || null,
          lastError,
          quotaReached,
        };
      },
      async updateCommentary() {},
      async healthCheck() {},
      async disconnect() {},
    };
  }

  const prisma = options.prisma || new PrismaClient();
  let writeQueue = Promise.resolve();
  const persistedBallSeqs = new Map();
  const persistedUserIds = new Set();
  const persistedChatIds = new Set();
  const persistedSummaries = new Map();
  const persistedPredictions = new Map();

  async function load() {
    await prisma.$connect();
    const users = await prisma.user.findMany({ orderBy: { createdAt: "asc" } });
    if (options.seedDemoMatch) {
      await prisma.match.upsert({
        where: { id: "demo" },
        update: {},
        create: {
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
        },
      });
    }
    const matchRows = await prisma.match.findMany({ orderBy: { createdAt: "asc" } });
    const matches = await Promise.all(matchRows.map(async (matchRow) => {
      const [balls, predictions, chat, summaries] = await Promise.all([
        prisma.ball.findMany({ where: { matchId: matchRow.id }, orderBy: { seq: "asc" } }),
        prisma.prediction.findMany({
          where: { matchId: matchRow.id },
          include: { user: { select: { name: true } } },
          orderBy: { createdAt: "asc" },
        }),
        prisma.chatMessage.findMany({
          where: { matchId: matchRow.id },
          orderBy: { timestamp: "desc" },
          take: 500,
        }),
        prisma.inningsSummary.findMany({
          where: { matchId: matchRow.id },
          orderBy: [{ cycle: "asc" }, { innings: "asc" }],
        }),
      ]);
      return {
        ...matchRow,
        createdAt: matchRow.createdAt.toISOString(),
        updatedAt: matchRow.updatedAt.toISOString(),
        startTime: matchRow.startTime && matchRow.startTime.toISOString(),
        feedUpdatedAt: matchRow.feedUpdatedAt && matchRow.feedUpdatedAt.toISOString(),
        balls: balls.map(({ id, matchId, timestamp, ...ball }) => ({
          ...ball,
          timestamp: timestamp.toISOString(),
        })),
        predictions: predictions.map(({ id, userId, matchId, user, createdAt, ...prediction }) => ({
          ...prediction,
          id,
          userId,
          name: user.name,
          createdAt: createdAt.toISOString(),
        })),
        chat: chat.reverse().map(({ id, userId, matchId, displayName, text, timestamp }) => ({
          id,
          userId,
          name: displayName,
          text,
          timestamp: timestamp.toISOString(),
        })),
        summaries: summaries.map(({ id, matchId, createdAt, ...summary }) => ({
          ...summary,
          id,
          createdAt: createdAt.toISOString(),
        })),
      };
    }));
    const state = {
      users: users.map(({ createdAt, ...user }) => ({ ...user, createdAt: createdAt.toISOString() })),
      matches,
    };

    for (const match of matches) {
      persistedBallSeqs.set(match.id, match.balls.reduce((max, ball) => Math.max(max, ball.seq), 0));
    }
    for (const user of users) persistedUserIds.add(user.id);
    for (const match of matches) {
      for (const message of match.chat) persistedChatIds.add(message.id);
      for (const summary of match.summaries) {
        persistedSummaries.set(summaryKey(match.id, summary), summarySignature(summary));
      }
      for (const prediction of match.predictions) {
        persistedPredictions.set(prediction.id, predictionSignature(prediction));
      }
    }
    return state;
  }

  function persist(state) {
    const snapshot = JSON.parse(JSON.stringify(state));
    const write = writeQueue.then(() => syncSnapshot(snapshot));
    writeQueue = write.then(() => undefined, () => undefined);
    return write;
  }

  async function syncSnapshot(snapshot) {
    const newUsers = snapshot.users.filter((user) => !persistedUserIds.has(user.id));
    await prisma.$transaction(async (transaction) => {
      if (newUsers.length) {
        await transaction.user.createMany({
          data: newUsers.map((user) => ({
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            salt: user.salt,
            passwordHash: user.passwordHash,
            createdAt: new Date(user.createdAt),
          })),
          skipDuplicates: true,
        });
      }
      for (const match of snapshot.matches) {
        const newBalls = match.balls.filter((ball) => ball.seq > (persistedBallSeqs.get(match.id) || 0));
        const newPredictions = match.predictions.filter((prediction) => !persistedPredictions.has(prediction.id));
        const changedPredictions = match.predictions.filter((prediction) => {
          const previous = persistedPredictions.get(prediction.id);
          return previous && previous !== predictionSignature(prediction);
        });
        const newMessages = match.chat.filter((message) => !persistedChatIds.has(message.id));
        const changedSummaries = match.summaries.filter(
          (summary) => persistedSummaries.get(summaryKey(match.id, summary)) !== summarySignature(summary),
        );
        const matchData = {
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
          nextSeq: match.nextSeq,
          provider: match.provider || null,
          externalMatchId: match.externalMatchId || null,
          matchType: match.matchType || null,
          statusText: match.statusText || null,
          homeScore: match.homeScore || null,
          awayScore: match.awayScore || null,
          startTime: match.startTime ? new Date(match.startTime) : null,
          feedUpdatedAt: match.feedUpdatedAt ? new Date(match.feedUpdatedAt) : null,
        };
        const matchUnique = match.provider && match.externalMatchId
          ? {
            provider_externalMatchId: {
              provider: match.provider,
              externalMatchId: match.externalMatchId,
            },
          }
          : { id: match.id };
        await transaction.match.upsert({
          where: matchUnique,
          create: { id: match.id, ...matchData },
          update: matchData,
        });
        if (newBalls.length) {
          await transaction.ball.createMany({
            data: newBalls.map((ball) => ({
              matchId: match.id,
              seq: ball.seq,
              cycle: ball.cycle,
              innings: ball.innings,
              overNumber: ball.overNumber,
              ballInOver: ball.ballInOver,
              over: ball.over,
              batter: ball.batter,
              bowler: ball.bowler,
              batRuns: ball.batRuns,
              extras: ball.extras,
              totalRuns: ball.totalRuns,
              delivery: ball.delivery,
              legal: ball.legal,
              wicket: ball.wicket,
              timestamp: new Date(ball.timestamp),
              commentary: ball.commentary,
            })),
            skipDuplicates: true,
          });
        }
        if (newPredictions.length) {
          await transaction.prediction.createMany({
            data: newPredictions.map((prediction) => ({
              id: prediction.id,
              userId: prediction.userId,
              matchId: match.id,
              cycle: prediction.cycle,
              innings: prediction.innings,
              over: prediction.over,
              bucket: prediction.bucket,
              points: prediction.points,
              scored: prediction.scored,
              actualRuns: prediction.actualRuns,
              createdAt: new Date(prediction.createdAt),
            })),
            skipDuplicates: true,
          });
        }
        for (const prediction of changedPredictions) {
          await transaction.prediction.update({
            where: { id: prediction.id },
            data: {
              points: prediction.points,
              scored: prediction.scored,
              actualRuns: prediction.actualRuns,
            },
          });
        }
        if (newMessages.length) {
          await transaction.chatMessage.createMany({
            data: newMessages.map((message) => ({
              id: message.id,
              userId: message.userId,
              matchId: match.id,
              displayName: message.name,
              text: message.text,
              timestamp: new Date(message.timestamp),
            })),
            skipDuplicates: true,
          });
        }
        for (const summary of changedSummaries) {
          await transaction.inningsSummary.upsert({
            where: {
              matchId_cycle_innings: {
                matchId: match.id,
                cycle: summary.cycle,
                innings: summary.innings,
              },
            },
            create: {
              id: summary.id,
              matchId: match.id,
              cycle: summary.cycle,
              innings: summary.innings,
              team: summary.team,
              score: summary.score,
              overs: summary.overs,
              summary: summary.summary,
              highlights: summary.highlights,
              createdAt: new Date(summary.createdAt),
            },
            update: {
              summary: summary.summary,
              highlights: summary.highlights,
            },
          });
        }
      }
    });

    for (const user of newUsers) persistedUserIds.add(user.id);
    for (const match of snapshot.matches) {
      persistedBallSeqs.set(
        match.id,
        Math.max(persistedBallSeqs.get(match.id) || 0, ...match.balls.map((ball) => ball.seq), 0),
      );
      for (const prediction of match.predictions) {
        persistedPredictions.set(prediction.id, predictionSignature(prediction));
      }
      for (const message of match.chat) persistedChatIds.add(message.id);
      for (const summary of match.summaries) {
        persistedSummaries.set(summaryKey(match.id, summary), summarySignature(summary));
      }
    }
  }

  async function getCricketFeedState() {
    const row = await prisma.cricketFeedState.findUnique({ where: { id: "cricketdata" } });
    return row && {
      lastRequestedAt: row.lastRequestedAt && row.lastRequestedAt.toISOString(),
      lastUpdatedAt: row.lastUpdatedAt && row.lastUpdatedAt.toISOString(),
      lastError: row.lastError,
      requestDate: row.requestDate,
      requestCount: row.requestCount,
      quotaReached: row.quotaReached,
    };
  }

  async function reserveCricketFeedRequest(now, intervalMs, dailyLimit) {
    return prisma.$transaction(async (transaction) => {
      await transaction.cricketFeedState.upsert({
        where: { id: "cricketdata" },
        update: {},
        create: { id: "cricketdata" },
      });
      const [row] = await transaction.$queryRaw`
        SELECT "lastRequestedAt", "lastUpdatedAt", "lastError", "requestDate", "requestCount", "quotaReached"
        FROM "CricketFeedState" WHERE "id" = 'cricketdata' FOR UPDATE
      `;
      const requestDate = now.toISOString().slice(0, 10);
      const requestCount = row.requestDate === requestDate ? row.requestCount : 0;
      const quotaReached = row.requestDate === requestDate && row.quotaReached;
      const lastRequestedAt = row.lastRequestedAt && new Date(row.lastRequestedAt).getTime();
      const state = {
        lastUpdatedAt: row.lastUpdatedAt && new Date(row.lastUpdatedAt).toISOString(),
        lastError: row.lastError,
        requestDate,
        requestCount,
        quotaReached,
      };
      if (quotaReached) return { allowed: false, reason: "provider-limit", state };
      if (requestCount >= dailyLimit) return { allowed: false, reason: "daily-limit", state };
      if (lastRequestedAt && now.getTime() - lastRequestedAt < intervalMs) {
        return { allowed: false, reason: "interval", state };
      }
      await transaction.cricketFeedState.update({
        where: { id: "cricketdata" },
        data: {
          lastRequestedAt: now,
          requestDate,
          requestCount: requestCount + 1,
          quotaReached: false,
        },
      });
      return {
        allowed: true,
        state: { ...state, requestCount: requestCount + 1 },
      };
    });
  }

  async function recordCricketFeedResult(lastUpdatedAt, lastError, quotaReached = false) {
    await prisma.cricketFeedState.upsert({
      where: { id: "cricketdata" },
      update: {
        lastUpdatedAt: lastUpdatedAt ? new Date(lastUpdatedAt) : undefined,
        lastError,
        quotaReached,
      },
      create: {
        id: "cricketdata",
        lastUpdatedAt: lastUpdatedAt ? new Date(lastUpdatedAt) : null,
        lastError,
        quotaReached,
      },
    });
  }

  async function updateCommentary(matchId, seq, commentary) {
    await prisma.ball.update({
      where: { matchId_seq: { matchId, seq } },
      data: { commentary },
    });
  }

  async function healthCheck() {
    await prisma.$queryRaw`SELECT 1`;
  }

  return {
    load,
    persist,
    getCricketFeedState,
    reserveCricketFeedRequest,
    recordCricketFeedResult,
    updateCommentary,
    healthCheck,
    disconnect: () => prisma.$disconnect(),
  };
}

function predictionSignature(prediction) {
  return JSON.stringify([prediction.points, prediction.scored, prediction.actualRuns]);
}

function summaryKey(matchId, summary) {
  return `${matchId}:${summary.cycle}:${summary.innings}`;
}

function summarySignature(summary) {
  return JSON.stringify([summary.summary, summary.highlights]);
}

module.exports = { createStore };
