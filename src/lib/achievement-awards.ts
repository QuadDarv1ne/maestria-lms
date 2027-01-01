import { db } from "@/lib/db";
import { createNotification } from "@/lib/notifications";
import { log } from "@/lib/logger";
import { getAchievements } from "@/data/achievements";
import type { AchievementCheckData } from "@/data/achievements";

/**
 * Server-side achievement checking. The client computes achievements on the
 * fly for display; this module is the notification counterpart: after a
 * progress-affecting event it re-checks every achievement, persists newly
 * earned ones in AchievementAward (idempotent via @@unique) and sends the
 * user an in-app notification + web push for each.
 */

export interface AchievementAwardResult {
  awarded: { id: string; title: string }[];
}

// Localized achievement titles (mirrors src/lib/locales/ru.json at the time
// of writing). The data module only exports i18n keys, and server-side push
// texts are hardcoded Russian elsewhere, so keep a fixed map here.
const ACHIEVEMENT_TITLES: Record<string, string> = {
  "first-step": "Первый шаг",
  student: "Студент",
  excellent: "Отличник",
  multitalented: "Многогранный",
  start: "Начало положено",
  halfway: "На полпути",
  "finish-line": "Финишная черта",
  marathoner: "Марафонец",
  networker: "Нетворкер",
  mentor: "Ментор",
  coder: "Кодер",
  hacker: "Хакер",
  "early-bird": "Ранний пташке",
  veteran: "Ветеран",
  completionist: "Комплектование",
  "problem-solver": "Решатель задач",
  "bright-mind": "Светлая голова",
  teacher: "Преподаватель",
};

async function buildCheckData(userId: string): Promise<AchievementCheckData | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      createdAt: true,
      _count: { select: { reviews: true } },
    },
  });
  if (!user) return null;

  const enrollments = await db.enrollment.findMany({
    where: { userId },
    select: {
      status: true,
      progress: true,
      course: { select: { categoryId: true } },
    },
  });

  const [completedLessonsCount, completedCodingAssignments, totalUsers, usersBefore] =
    await Promise.all([
      db.progress.count({ where: { userId, completed: true } }),
      db.progress.count({
        where: {
          userId,
          completed: true,
          lesson: { type: { in: ["coding", "assignment"] } },
        },
      }),
      db.user.count(),
      db.user.count({ where: { createdAt: { lt: user.createdAt } } }),
    ]);

  return {
    enrollmentsCount: enrollments.length,
    uniqueCategories: new Set(
      enrollments.map((e) => e.course.categoryId).filter(Boolean),
    ).size,
    completedLessonsCount,
    has50Progress: enrollments.some((e) => e.progress >= 50),
    completedCoursesCount: enrollments.filter(
      (e) => e.status === "completed" || e.progress >= 100,
    ).length,
    reviewsCount: user._count.reviews,
    codingAssignments: completedCodingAssignments,
    userRegistrationOrder: usersBefore + 1,
    totalUsers,
    isTeacherOrAdmin: user.role === "teacher" || user.role === "admin",
    isRegistered: true,
    anyProgress:
      enrollments.some((e) => e.progress > 0) || completedLessonsCount > 0,
  };
}

/**
 * Re-check all achievements for a user, persist and notify about new awards.
 * Fire-and-forget friendly: never throws, logs failures instead.
 */
export async function checkAchievements(userId: string): Promise<AchievementAwardResult> {
  const awarded: { id: string; title: string }[] = [];

  try {
    const checkData = await buildCheckData(userId);
    if (!checkData) return { awarded };

    const alreadyAwarded = await db.achievementAward.findMany({
      where: { userId },
      select: { achievementId: true },
    });
    const awardedIds = new Set(alreadyAwarded.map((a) => a.achievementId));

    for (const achievement of getAchievements()) {
      if (awardedIds.has(achievement.id)) continue;
      let status: string;
      try {
        status = achievement.check(checkData).status;
      } catch {
        continue;
      }
      if (status !== "earned") continue;

      try {
        await db.achievementAward.create({
          data: {
            userId,
            achievementId: achievement.id,
            meta: JSON.stringify({
              enrollmentsCount: checkData.enrollmentsCount,
              completedCoursesCount: checkData.completedCoursesCount,
              completedLessonsCount: checkData.completedLessonsCount,
            }),
          },
        });
      } catch {
        // Unique constraint violation — another request awarded it first.
        continue;
      }

      const title = ACHIEVEMENT_TITLES[achievement.id] ?? achievement.id;
      awarded.push({ id: achievement.id, title });
    }

    // Notify after persisting all awards (order: oldest achievement first —
    // getAchievements order), so the push list matches the DB rows.
    for (const award of awarded) {
      await createNotification({
        userId,
        type: "achievement",
        title: "Новое достижение!",
        message: `Вы получили достижение «${award.title}»`,
        link: "/achievements",
      }).catch((err: unknown) =>
        log.error("Failed to send achievement notification", {
          userId,
          achievementId: award.id,
          error: err,
        }),
      );
    }
  } catch (err: unknown) {
    log.error("Achievement check failed", { userId, error: err });
  }

  return { awarded };
}

/**
 * Fire-and-forget wrapper for route handlers.
 */
export function checkAchievementsInBackground(userId: string): void {
  void checkAchievements(userId);
}
