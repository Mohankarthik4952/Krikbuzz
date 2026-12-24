const { PrismaClient } = require("@prisma/client");

function createStore(options = {}) {
  if (options.memory) {
    return {
      async load() {},
      async persist() {},
      async updateCommentary() {},
      async healthCheck() {},
      async disconnect() {},
    };
  }

  const prisma = options.prisma || new PrismaClient();
  let writeQueue = Promise.resolve();
  let persistedBallSeq = 0;
  const persistedUserIds = new Set();
  const persistedChatIds = new Set();
  const persistedSummaries = new Map();
  const persistedPredictions = new Map();

  async function load() {
    await prisma.$connect();
    const [users, matchRow] = await Promise.all([
      prisma.user.findMany({ orderBy: { createdAt: "asc" } }),
      options.seedDemoMatch
        ? prisma.match.upsert({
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
        })
        : prisma.match.findUnique({ where: { id: "demo" } }),
    ]);
    if (!matchRow) {
      for (const user of users) persistedUserIds.add(user.id);
      return {
        users: users.map(({ createdAt, ...user }) => ({ ...user, createdAt: createdAt.toISOString() })),
        matches: [],
      };
    }

    const [balls, predictions, chat, summaries] = await Promise.all([
      prisma.ball.findMany({ where: { matchId: "demo" }, orderBy: { seq: "asc" } }),
      prisma.prediction.findMany({
        where: { matchId: "demo" },
        include: { user: { select: { name: true } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.chatMessage.findMany({
        where: { matchId: "demo" },
        orderBy: { timestamp: "desc" },
        take: 500,
      }),
      prisma.inningsSummary.findMany({
        where: { matchId: "demo" },
        orderBy: [{ cycle: "asc" }, { innings: "asc" }],
      }),
    ]);

    const match = {
      ...matchRow,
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
    const state = {
      users: users.map(({ createdAt, ...user }) => ({ ...user, createdAt: createdAt.toISOString() })),
      matches: [match],
    };

    persistedBallSeq = match.balls.reduce((max, ball) => Math.max(max, ball.seq), 0);
    for (const user of users) persistedUserIds.add(user.id);
    for (const message of match.chat) persistedChatIds.add(message.id);
    for (const summary of match.summaries) {
      persistedSummaries.set(summaryKey(summary), summarySignature(summary));
    }
    for (const prediction of match.predictions) {
      persistedPredictions.set(prediction.id, predictionSignature(prediction));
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
    const match = snapshot.matches.find((item) => item.id === "demo");
    const newUsers = snapshot.users.filter((user) => !persistedUserIds.has(user.id));
    if (!match) {
      if (newUsers.length) {
        await prisma.user.createMany({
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
        for (const user of newUsers) persistedUserIds.add(user.id);
      }
      return;
    }
    const newBalls = match.balls.filter((ball) => ball.seq > persistedBallSeq);
    const newPredictions = match.predictions.filter((prediction) => !persistedPredictions.has(prediction.id));
    const changedPredictions = match.predictions.filter((prediction) => {
      const previous = persistedPredictions.get(prediction.id);
      return previous && previous !== predictionSignature(prediction);
    });
    const newMessages = match.chat.filter((message) => !persistedChatIds.has(message.id));
    const changedSummaries = match.summaries.filter(
      (summary) => persistedSummaries.get(summaryKey(summary)) !== summarySignature(summary),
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
    };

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
      await transaction.match.upsert({
        where: { id: match.id },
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
    });

    for (const user of newUsers) persistedUserIds.add(user.id);
    persistedBallSeq = Math.max(persistedBallSeq, ...newBalls.map((ball) => ball.seq), persistedBallSeq);
    for (const prediction of match.predictions) {
      persistedPredictions.set(prediction.id, predictionSignature(prediction));
    }
    for (const message of newMessages) persistedChatIds.add(message.id);
    for (const summary of changedSummaries) {
      persistedSummaries.set(summaryKey(summary), summarySignature(summary));
    }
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
    updateCommentary,
    healthCheck,
    disconnect: () => prisma.$disconnect(),
  };
}

function predictionSignature(prediction) {
  return JSON.stringify([prediction.points, prediction.scored, prediction.actualRuns]);
}

function summaryKey(summary) {
  return `${summary.cycle}:${summary.innings}`;
}

function summarySignature(summary) {
  return JSON.stringify([summary.summary, summary.highlights]);
}

module.exports = { createStore };
