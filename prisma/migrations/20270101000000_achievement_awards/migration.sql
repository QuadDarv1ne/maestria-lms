-- Migration: achievement_awards
--
-- Gamification: achievements are computed on the fly from progress stats, but
-- an award row records that the user has already been notified about earning
-- one. The (userId, achievementId) pair is unique, so awarding is idempotent:
-- a re-check never sends a duplicate push. Rows cascade with the user.

-- CreateTable
CREATE TABLE "AchievementAward" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "achievementId" TEXT NOT NULL,
    "awardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "meta" TEXT,

    CONSTRAINT "AchievementAward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AchievementAward_userId_achievementId_key" ON "AchievementAward"("userId", "achievementId");

-- CreateIndex
CREATE INDEX "AchievementAward_achievementId_idx" ON "AchievementAward"("achievementId");

-- AddForeignKey
ALTER TABLE "AchievementAward" ADD CONSTRAINT "AchievementAward_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
