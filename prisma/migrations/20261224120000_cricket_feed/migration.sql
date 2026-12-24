ALTER TABLE "Match"
  ADD COLUMN "provider" TEXT,
  ADD COLUMN "externalMatchId" TEXT,
  ADD COLUMN "matchType" TEXT,
  ADD COLUMN "statusText" TEXT,
  ADD COLUMN "homeScore" TEXT,
  ADD COLUMN "awayScore" TEXT,
  ADD COLUMN "startTime" TIMESTAMPTZ(3),
  ADD COLUMN "feedUpdatedAt" TIMESTAMPTZ(3);

CREATE UNIQUE INDEX "Match_provider_externalMatchId_key"
  ON "Match"("provider", "externalMatchId");

CREATE TABLE "CricketFeedState" (
  "id" TEXT NOT NULL,
  "lastRequestedAt" TIMESTAMPTZ(3),
  "lastUpdatedAt" TIMESTAMPTZ(3),
  "lastError" TEXT,
  "requestDate" TEXT,
  "requestCount" INTEGER NOT NULL DEFAULT 0,
  "quotaReached" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "CricketFeedState_pkey" PRIMARY KEY ("id")
);
