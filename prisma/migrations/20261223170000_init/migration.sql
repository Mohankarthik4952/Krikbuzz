CREATE TABLE "User" (
  "id" UUID NOT NULL,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'fan',
  "salt" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Match" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "homeTeam" TEXT NOT NULL,
  "awayTeam" TEXT NOT NULL,
  "battingTeam" TEXT NOT NULL,
  "bowlingTeam" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'LIVE',
  "innings" INTEGER NOT NULL DEFAULT 1,
  "cycle" INTEGER NOT NULL DEFAULT 1,
  "runs" INTEGER NOT NULL DEFAULT 0,
  "wickets" INTEGER NOT NULL DEFAULT 0,
  "legalBalls" INTEGER NOT NULL DEFAULT 0,
  "nextSeq" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "Match_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Ball" (
  "id" UUID NOT NULL,
  "matchId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "cycle" INTEGER NOT NULL,
  "innings" INTEGER NOT NULL,
  "overNumber" INTEGER NOT NULL,
  "ballInOver" INTEGER NOT NULL,
  "over" TEXT NOT NULL,
  "batter" TEXT NOT NULL,
  "bowler" TEXT NOT NULL,
  "batRuns" INTEGER NOT NULL,
  "extras" INTEGER NOT NULL,
  "totalRuns" INTEGER NOT NULL,
  "delivery" TEXT NOT NULL,
  "legal" BOOLEAN NOT NULL,
  "wicket" TEXT,
  "timestamp" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "commentary" TEXT NOT NULL DEFAULT '',
  CONSTRAINT "Ball_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Prediction" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "matchId" TEXT NOT NULL,
  "cycle" INTEGER NOT NULL,
  "innings" INTEGER NOT NULL,
  "over" INTEGER NOT NULL,
  "bucket" TEXT NOT NULL,
  "points" INTEGER NOT NULL DEFAULT 0,
  "scored" BOOLEAN NOT NULL DEFAULT false,
  "actualRuns" INTEGER,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Prediction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ChatMessage" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "matchId" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "timestamp" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ChatMessage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InningsSummary" (
  "id" UUID NOT NULL,
  "matchId" TEXT NOT NULL,
  "cycle" INTEGER NOT NULL,
  "innings" INTEGER NOT NULL,
  "team" TEXT NOT NULL,
  "score" TEXT NOT NULL,
  "overs" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "highlights" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InningsSummary_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE UNIQUE INDEX "Ball_matchId_seq_key" ON "Ball"("matchId", "seq");
CREATE INDEX "Ball_matchId_cycle_innings_overNumber_seq_idx" ON "Ball"("matchId", "cycle", "innings", "overNumber", "seq");
CREATE UNIQUE INDEX "Prediction_userId_matchId_cycle_innings_over_key" ON "Prediction"("userId", "matchId", "cycle", "innings", "over");
CREATE INDEX "Prediction_matchId_cycle_innings_over_idx" ON "Prediction"("matchId", "cycle", "innings", "over");
CREATE INDEX "ChatMessage_matchId_timestamp_idx" ON "ChatMessage"("matchId", "timestamp");
CREATE UNIQUE INDEX "InningsSummary_matchId_cycle_innings_key" ON "InningsSummary"("matchId", "cycle", "innings");

ALTER TABLE "Ball" ADD CONSTRAINT "Ball_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Prediction" ADD CONSTRAINT "Prediction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Prediction" ADD CONSTRAINT "Prediction_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InningsSummary" ADD CONSTRAINT "InningsSummary_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
