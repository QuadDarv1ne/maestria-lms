-- Incremental migration: achievement_awards
--
-- Gamification awards for databases provisioned before this table existed
-- (the base schema 0_init_sqlite_schema is applied once and never re-run).
-- Fresh databases already get AchievementAward from schema.sqlite.sql; the
-- IF NOT EXISTS DDL makes this file a no-op for them.

-- CreateTable
CREATE TABLE IF NOT EXISTS "AchievementAward" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "achievementId" TEXT NOT NULL,
    "awardedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "meta" TEXT,
    CONSTRAINT "AchievementAward_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AchievementAward_userId_achievementId_key" ON "AchievementAward"("userId", "achievementId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AchievementAward_achievementId_idx" ON "AchievementAward"("achievementId");
