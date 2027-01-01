import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/db";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { handleApiError } from "@/lib/api-errors";
import { validateParams, idOrSlugSchema } from "@/lib/request-validation";
import { CERTIFICATE_PREFIX } from "@/lib/constants";
import { computeLessonScore } from "@/lib/lesson-score";
import { checkAchievementsInBackground } from "@/lib/achievement-awards";
import { z } from "zod";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("progress", RATE_LIMITS.progress);

const patchProgressSchema = z.object({
  lessonId: z.string().uuid(),
  completed: z.boolean().optional(),
  timeSpent: z.number().int().min(0).optional(),
});

// GET /api/courses/[id]/progress — Get full progress overview for a course
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;

  try {
    const { id: courseId } = await params;
    const paramCheck = validateParams({ id: courseId }, z.object({ id: idOrSlugSchema }));
    if ("response" in paramCheck) return paramCheck.response;

    const session = await getAuthSession();
    if (!requireAuth(session)) {
      return authErrorResponse();
    }

    const userId = session.user.id;

    // Resolve course ID and fetch structure in one query (support both UUID and slug)
    const courseWithModules = await db.course.findFirst({
      where: { OR: [{ id: courseId }, { slug: courseId }] },
      select: {
        id: true,
        title: true,
        modules: {
          include: {
            lessons: {
              select: {
                id: true,
                title: true,
                sortOrder: true,
                type: true,
              },
              orderBy: { sortOrder: "asc" },
            },
          },
          orderBy: { sortOrder: "asc" },
        },
      },
    });

    if (!courseWithModules) {
      return NextResponse.json(
        { error: "Курс не найден" },
        { status: 404 }
      );
    }

    const resolvedCourseId = courseWithModules.id;

    // Verify enrollment
    const enrollment = await db.enrollment.findUnique({
      where: {
        userId_courseId: { userId, courseId: resolvedCourseId },
      },
      select: { id: true, status: true, progress: true },
    });

    if (!enrollment) {
      return NextResponse.json(
        { error: "Вы не записаны на этот курс" },
        { status: 403 }
      );
    }

    // Get all progress records for this user in this course
    const allLessonIds = courseWithModules.modules.flatMap((m: { id: string; lessons: { id: string }[] }) =>
      m.lessons.map((l: { id: string }) => l.id)
    );

    const progressRecords = await db.progress.findMany({
      where: {
        userId,
        lessonId: { in: allLessonIds },
      },
      select: {
        lessonId: true,
        completed: true,
        score: true,
        timeSpent: true,
        lastAccessed: true,
      },
    });

    // Build progress map
    const progressMap = new Map(
      progressRecords.map((p: { lessonId: string; completed: boolean; score: number | null; timeSpent: number; lastAccessed: Date | null }) => [p.lessonId, p])
    );

    // Calculate overall stats
    const totalLessons = allLessonIds.length;
    const completedLessons = progressRecords.filter((p: { completed: boolean }) => p.completed).length;
    const totalTimeSpent = progressRecords.reduce(
      (sum: number, p: { timeSpent: number }) => sum + p.timeSpent,
      0
    );
    const courseProgress =
      totalLessons > 0
        ? Math.round((completedLessons / totalLessons) * 100)
        : 0;

    // Build module-level progress
    const modulesWithProgress = courseWithModules.modules.map((module: { id: string; title: string; sortOrder: number; lessons: { id: string; title: string; sortOrder: number; type: string }[] }) => {
      const moduleLessons = module.lessons.length;
      const moduleCompleted = module.lessons.filter((l: { id: string }) => {
        const p = progressMap.get(l.id);
        return p?.completed;
      }).length;
      const moduleTimeSpent = module.lessons.reduce((sum: number, l: { id: string }) => {
        const p = progressMap.get(l.id);
        return sum + (p?.timeSpent || 0);
      }, 0);

      return {
        id: module.id,
        title: module.title,
        sortOrder: module.sortOrder,
        totalLessons: moduleLessons,
        completedLessons: moduleCompleted,
        progress:
          moduleLessons > 0
            ? Math.round((moduleCompleted / moduleLessons) * 100)
            : 0,
        timeSpent: moduleTimeSpent,
        lessons: module.lessons.map((lesson: { id: string; title: string; sortOrder: number; type: string }) => {
          const p = progressMap.get(lesson.id);
          return {
            id: lesson.id,
            title: lesson.title,
            sortOrder: lesson.sortOrder,
            type: lesson.type,
            completed: p?.completed || false,
            score: p?.score ?? null,
            timeSpent: p?.timeSpent || 0,
            lastAccessed: p?.lastAccessed?.toISOString() || null,
          };
        }),
      };
    });

    // Calculate streak info (consecutive days with progress, UTC-based)
    const utcDateKey = (d: Date): string => d.toISOString().split("T")[0];

    const activeDays = new Set(
      progressRecords
        .filter((p: { lastAccessed: Date | null }): p is typeof p & { lastAccessed: Date } => p.lastAccessed !== null)
        .map((p: { lastAccessed: Date }) => utcDateKey(p.lastAccessed)),
    );

    const now = new Date();
    const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    let currentStreak = 0;
    const cursor = new Date(todayUtc);
    // Streak may start today or yesterday; otherwise it is broken.
    if (!activeDays.has(utcDateKey(cursor))) {
      cursor.setUTCDate(cursor.getUTCDate() - 1);
    }
    if (activeDays.has(utcDateKey(cursor))) {
      currentStreak = 1;
      for (;;) {
        cursor.setUTCDate(cursor.getUTCDate() - 1);
        if (activeDays.has(utcDateKey(cursor))) {
          currentStreak++;
        } else {
          break;
        }
      }
    }

    return NextResponse.json({
      courseId: resolvedCourseId,
      courseTitle: courseWithModules.title,
      enrollmentStatus: enrollment.status,
      enrollmentProgress: enrollment.progress,
      overall: {
        totalLessons,
        completedLessons,
        courseProgress,
        totalTimeSpent,
        currentStreak,
      },
      modules: modulesWithProgress,
    });
  } catch (error: unknown) {
    return handleApiError(error, { context: "GET /api/courses/[id]/progress" });
  }
}

// PATCH /api/courses/[id]/progress — Update progress for a specific lesson
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;

  try {
    const { id: courseId } = await params;
    const paramCheck = validateParams({ id: courseId }, z.object({ id: idOrSlugSchema }));
    if ("response" in paramCheck) return paramCheck.response;

    const session = await getAuthSession();
    if (!requireAuth(session)) {
      return authErrorResponse();
    }

    const userId = session.user.id;

    // Resolve course ID (support both UUID and slug)
    const course = await db.course.findFirst({
      where: { OR: [{ id: courseId }, { slug: courseId }] },
      select: { id: true },
    });

    if (!course) {
      return NextResponse.json(
        { error: "Курс не найден" },
        { status: 404 }
      );
    }

    const resolvedCourseId = course.id;

    // Verify enrollment
    const enrollment = await db.enrollment.findUnique({
      where: {
        userId_courseId: { userId, courseId: resolvedCourseId },
      },
      select: { id: true, status: true },
    });

    if (!enrollment || enrollment.status !== "active") {
      return NextResponse.json(
        { error: "Необходима активная запись на курс" },
        { status: 403 }
      );
    }

    // Validate body
    const body = await request.json();
    const parsed = patchProgressSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Ошибка валидации",
          details: parsed.error.issues.map((i) => ({
            field: i.path.join("."),
            message: i.message,
          })),
        },
        { status: 400 }
      );
    }

    const { lessonId, completed, timeSpent } = parsed.data;

    // Verify lesson belongs to this course
    const lesson = await db.lesson.findUnique({
      where: { id: lessonId },
      select: {
        id: true,
        module: {
          select: { courseId: true },
        },
      },
    });

    if (!lesson || lesson.module.courseId !== resolvedCourseId) {
      return NextResponse.json(
        { error: "Урок не найден в этом курсе" },
        { status: 404 }
      );
    }

    // The score is derived from graded submissions, never taken from the body:
    // the client cannot know the answer key, and accepting `score` here let a
    // student publish any result they liked.
    const score = completed ? await computeLessonScore(userId, lessonId) : undefined;

    // Upsert progress
    const progress = await db.progress.upsert({
      where: {
        userId_lessonId: { userId, lessonId },
      },
      create: {
        userId,
        lessonId,
        completed: completed ?? false,
        score: score ?? null,
        timeSpent: timeSpent ?? 0,
        lastAccessed: new Date(),
      },
      update: {
        ...(completed !== undefined && { completed }),
        ...(score !== undefined && { score }),
        // Same contract as the lesson route: the body is the lesson length
        // in minutes, so a repeat save must replace it, not add it again.
        ...(timeSpent ? { timeSpent } : {}),
        lastAccessed: new Date(),
      },
    });

    // Recalculate course-level progress (parallel: lesson count + completed count)
    const [allLessonIds, completedCount] = await Promise.all([
      db.lesson.findMany({
        where: { module: { courseId: resolvedCourseId } },
        select: { id: true },
      }),
      db.progress.count({
        where: {
          userId,
          lesson: { module: { courseId: resolvedCourseId } },
          completed: true,
        },
      }),
    ]);

    const totalLessonCount = allLessonIds.length;

    const courseProgress =
      totalLessonCount > 0
        ? Math.round((completedCount / totalLessonCount) * 100)
        : 0;

    // Update enrollment progress + auto-issue certificate (mirrors POST
    // /api/courses/[id]/lessons/[lessonId] to keep the two paths consistent)
    const [courseData, wasAlreadyCompleted] = await Promise.all([
      db.course.findUnique({
        where: { id: resolvedCourseId },
        select: {
          id: true,
          title: true,
          hasCertificate: true,
        },
      }),
      db.enrollment.findUnique({
        where: { id: enrollment.id },
        select: { status: true },
      }),
    ]);

    const wasCompleted = wasAlreadyCompleted?.status === "completed";

    await db.enrollment.update({
      where: { id: enrollment.id },
      data: {
        progress: courseProgress,
        status: courseProgress === 100 ? "completed" : "active",
        completedAt: courseProgress === 100 ? new Date() : null,
      },
    });

    // Auto-create certificate on first-time completion (inside transaction to
    // prevent duplicates)
    if (courseProgress === 100 && !wasCompleted && courseData?.hasCertificate) {
      const existingCert = await db.certificate.findUnique({
        where: { userId_courseId: { userId, courseId: resolvedCourseId } },
        select: { id: true },
      });

      if (!existingCert) {
        const year = new Date().getFullYear();
        const uniqueSuffix = crypto.randomUUID().slice(0, 8).toUpperCase();
        const certNumber = `${CERTIFICATE_PREFIX}-${year}-${uniqueSuffix}`;
        await db.certificate.create({
          data: {
            userId,
            courseId: resolvedCourseId,
            certificateNumber: certNumber,
          },
        });
      }
    }

    // Achievements affected by progress changes (start, halfway, finish-line,
    // coder, ...) — fire-and-forget after the enrollment update settles.
    checkAchievementsInBackground(userId);

    return NextResponse.json({
      progress: {
        id: progress.id,
        lessonId: progress.lessonId,
        completed: progress.completed,
        score: progress.score,
        timeSpent: progress.timeSpent,
        lastAccessed: progress.lastAccessed.toISOString(),
      },
      courseProgress,
      courseCompleted: courseProgress === 100,
    });
  } catch (error: unknown) {
    return handleApiError(error, {
      context: "PATCH /api/courses/[id]/progress",
    });
  }
}