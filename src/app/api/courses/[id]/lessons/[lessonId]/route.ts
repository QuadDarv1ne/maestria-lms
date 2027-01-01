import { NextRequest, NextResponse } from "next/server";
import { db, Prisma } from "@/lib/db";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { z } from "zod";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { createNotification } from "@/lib/notifications";
import { checkAchievementsInBackground } from "@/lib/achievement-awards";
import { handleApiError } from "@/lib/api-errors";
import { log } from "@/lib/logger";
import { CERTIFICATE_PREFIX } from "@/lib/constants";
import { env } from "@/lib/env";
import { dispatchEmail } from "@/lib/email-dispatch";
import { certificateEmail } from "@/lib/emails";
import { validateParams, idOrSlugSchema, uuidSchema } from "@/lib/request-validation";
import { publicAssignmentOptions } from "@/lib/assignment-options";
import { isMultipleChoiceAnswer } from "@/lib/assignment-grading";
import { computeLessonScore } from "@/lib/lesson-score";
import { canViewUnpublishedCourse } from "@/lib/lesson-access";

export const runtime = "nodejs";

const updateProgressSchema = z.object({
  completed: z.boolean().optional(),
  timeSpent: z.number().int().min(0).optional(),
});

const checkRateLimit = rateLimit("progress", RATE_LIMITS.progress);
const checkLessonGetRateLimit = rateLimit("lessonGet", RATE_LIMITS.default);

// GET: Получить содержимое шага (урока) с полной навигацией по курсу
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; lessonId: string }> }
) {
  const blocked = checkLessonGetRateLimit(request);
  if (blocked) return blocked;
  try {
    const { id: courseId, lessonId } = await params;
    const paramCheck = validateParams(
      { id: courseId, lessonId },
      z.object({ id: idOrSlugSchema, lessonId: uuidSchema }),
    );
    if ("response" in paramCheck) return paramCheck.response;

    // Resolve course ID (support both UUID and slug)
    const course = await db.course.findFirst({
      where: { OR: [{ id: courseId }, { slug: courseId }] },
      select: { id: true, teacherId: true, isPublished: true },
    });

    if (!course) {
      return NextResponse.json(
        { error: "Шаг не найден" },
        { status: 404 }
      );
    }

    const resolvedCourseId = course.id;

    // Получаем урок с информацией о модуле и курсе
    const lesson = await db.lesson.findUnique({
      where: { id: lessonId },
      include: {
        module: {
          select: {
            id: true,
            title: true,
            courseId: true,
            sortOrder: true,
          },
        },
        assignments: {
          select: {
            id: true,
            title: true,
            description: true,
            type: true,
            points: true,
            options: true,
            correctAnswer: true,
            maxAttempts: true,
            timeLimit: true,
          },
        },
      },
    });

    if (!lesson || !lesson.module || lesson.module.courseId !== resolvedCourseId) {
      return NextResponse.json(
        { error: "Шаг не найден" },
        { status: 404 }
      );
    }

    // Проверяем доступ
    let isEnrolled = false;
    let progressData = null;
    let completedLessonIds: string[] = [];
    let enrollmentStatus: string | null = null;
    let lessonLastAccessed: Date | null = null;

    const session = await getAuthSession();
    const userId = session?.user?.id ?? null;
    if (userId) {
      // Parallel: enrollment, progress, and completed lessons
      const [enrollmentResult, progressResult, completedProgress] = await Promise.all([
        db.enrollment.findUnique({
          where: {
            userId_courseId: {
              userId,
              courseId: resolvedCourseId,
            },
          },
          select: { status: true },
        }),
        db.progress.findUnique({
          where: {
            userId_lessonId: {
              userId,
              lessonId,
            },
          },
        }),
        db.progress.findMany({
          where: {
            userId,
            lesson: { module: { courseId: resolvedCourseId } },
            completed: true,
          },
          select: { lessonId: true },
        }),
      ]);

      enrollmentStatus = enrollmentResult?.status ?? null;
      isEnrolled = !!enrollmentResult && enrollmentResult.status === "active";
      enrollmentStatus = enrollmentResult?.status ?? null;
      progressData = progressResult;
      lessonLastAccessed = progressResult?.lastAccessed ?? null;
      completedLessonIds = completedProgress.map((p: { lessonId: string }) => p.lessonId);
    }

    // A draft course is readable only by its teacher, an admin or a student who
    // already holds it; the lesson UUID must not be a way around that.
    if (!canViewUnpublishedCourse(course, session, enrollmentStatus)) {
      return NextResponse.json({ error: "Курс недоступен" }, { status: 403 });
    }

    // Если урок не бесплатный и пользователь не записан — доступ запрещён
    if (!lesson.isFree && !isEnrolled) {
      return NextResponse.json(
        { error: "Запишитесь на курс для доступа к этому шагу" },
        { status: 403 }
      );
    }

    // The assignment timer (see assignments/[assignmentId]) anchors on the
    // earliest activity — the first submission or Progress.lastAccessed. A
    // student who had just opened the lesson had neither, so the first attempt
    // was effectively unbounded. Opening a lesson that contains a timed
    // assignment now records the start; an existing Progress row is left
    // untouched so re-opening the page cannot push the deadline forward.
    const timedAssignments = lesson.assignments.filter(
      (a: { timeLimit: number | null }) => a.timeLimit !== null && a.timeLimit > 0,
    );
    if (userId && progressData === null && timedAssignments.length > 0) {
      const startedAt = new Date();
      await db.progress.upsert({
        where: { userId_lessonId: { userId, lessonId } },
        create: { userId, lessonId, lastAccessed: startedAt },
        update: {},
      });
      lessonLastAccessed = startedAt;
    }

    // The same anchor the submit route enforces: the earliest of the first
    // submission and Progress.lastAccessed, plus the assignment's time limit.
    // Sending it to the browser keeps the countdown from restarting at the full
    // limit after a reload (the server would refuse the answer anyway).
    const assignmentDeadlines = new Map<string, string>();
    if (userId && timedAssignments.length > 0) {
      const firstSubmissions = await db.assignmentSubmission.findMany({
        where: {
          userId,
          assignmentId: { in: timedAssignments.map((a: { id: string }) => a.id) },
        },
        orderBy: { submittedAt: "asc" },
        select: { assignmentId: true, submittedAt: true },
      });
      const firstSubmissionByAssignment = new Map<string, Date>();
      for (const sub of firstSubmissions) {
        if (!firstSubmissionByAssignment.has(sub.assignmentId)) {
          firstSubmissionByAssignment.set(sub.assignmentId, sub.submittedAt);
        }
      }
      for (const assignment of timedAssignments) {
        const limitMinutes = assignment.timeLimit;
        if (!limitMinutes || limitMinutes <= 0) continue;
        const anchors = [
          firstSubmissionByAssignment.get(assignment.id),
          lessonLastAccessed ?? undefined,
        ].filter((d): d is Date => d instanceof Date);
        if (anchors.length === 0) continue;
        const startedAtMs = Math.min(...anchors.map((d) => d.getTime()));
        assignmentDeadlines.set(
          assignment.id,
          new Date(startedAtMs + limitMinutes * 60_000).toISOString(),
        );
      }
    }

    // ====== Вычисляем глобальный prev/next шаг через все модули ======
    // Получаем все модули курса с их уроками, отсортированные
    const courseModules = await db.module.findMany({
      where: { courseId: resolvedCourseId },
      orderBy: { sortOrder: "asc" },
      select: {
        id: true,
        lessons: {
          select: { id: true },
          orderBy: { sortOrder: "asc" },
        },
      },
    });

    // Строим плоский список всех уроков по порядку
    const allLessonsFlat = courseModules.flatMap((m: { id: string; lessons: { id: string }[] }) =>
      m.lessons.map((l: { id: string }) => ({
        id: l.id,
        moduleId: m.id,
      }))
    );

    const currentFlatIndex = allLessonsFlat.findIndex((l: { id: string; moduleId: string }) => l.id === lessonId);
    const prevStepId = currentFlatIndex > 0 ? allLessonsFlat[currentFlatIndex - 1].id : null;
    const nextStepId =
      currentFlatIndex < allLessonsFlat.length - 1
        ? allLessonsFlat[currentFlatIndex + 1].id
        : null;

    // `options` carries the answer key for matching/ordering/drag_drop (the
    // course editor writes the correct pairs, sequence and groups there), so
    // the stored payload must be projected before it reaches the browser.
    const assignments = lesson.assignments.map(({ correctAnswer, ...assignment }) => ({
      ...assignment,
      options: publicAssignmentOptions(assignment.type, assignment.options),
      // The key itself stays on the server. The flag only tells the quiz
      // whether more than one option can be right.
      multiple: assignment.type === "quiz" && isMultipleChoiceAnswer(correctAnswer),
      // Absolute deadline (ISO) for timed assignments, so the countdown in the
      // browser matches the clock the server enforces.
      deadline: assignmentDeadlines.get(assignment.id) ?? null,
    }));

    return NextResponse.json({
      lesson: {
        id: lesson.id,
        title: lesson.title,
        type: lesson.type,
        content: lesson.content,
        videoUrl: lesson.videoUrl,
        duration: lesson.duration,
        isFree: lesson.isFree,
        sortOrder: lesson.sortOrder,
        completed: completedLessonIds.includes(lessonId),
        module: lesson.module,
        assignments,
        progress: progressData || null,
        prevStepId,
        nextStepId,
        isEnrolled,
      },
      navigation: {
        totalSteps: allLessonsFlat.length,
        currentStepIndex: currentFlatIndex,
        completedSteps: completedLessonIds.length,
        prevStepId,
        nextStepId,
      },
    }, { status: 200 });
  } catch (error: unknown) {
    return handleApiError(error, { route: "courses/[id]/lessons/[lessonId] GET" });
  }
}

// POST: Отправить прогресс / отметить шаг как пройденный
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; lessonId: string }> }
) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const { id: courseId, lessonId } = await params;
    const paramCheck = validateParams(
      { id: courseId, lessonId },
      z.object({ id: idOrSlugSchema, lessonId: uuidSchema }),
    );
    if ("response" in paramCheck) return paramCheck.response;

    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const userId = session.user.id;

    // Resolve course and verify lesson access in parallel
    const [course, lesson] = await Promise.all([
      db.course.findFirst({
        where: { OR: [{ id: courseId }, { slug: courseId }] },
        select: { id: true, teacherId: true, isPublished: true },
      }),
      db.lesson.findUnique({
        where: { id: lessonId },
        select: {
          isFree: true,
          module: { select: { courseId: true } },
        },
      }),
    ]);

    if (!course) {
      return NextResponse.json({ error: "Шаг не найден" }, { status: 404 });
    }

    if (!lesson || !lesson.module || lesson.module.courseId !== course.id) {
      return NextResponse.json({ error: "Шаг не найден" }, { status: 404 });
    }

    const resolvedCourseId = course.id;

    // Enrollment answers two gates at once: a draft is only open to someone
    // with a standing (non-cancelled) enrollment, a paid lesson only to an
    // active one. Reading the status once covers both.
    const enrollmentStatus =
      !lesson.isFree || !course.isPublished
        ? (await db.enrollment.findUnique({
            where: { userId_courseId: { userId, courseId: resolvedCourseId } },
            select: { status: true },
          }))?.status ?? null
        : null;

    // Without this, any student could complete the free lessons of a course
    // that was never published — writing Progress rows and, further down,
    // issuing a certificate for a course that does not exist publicly.
    if (!canViewUnpublishedCourse(course, session, enrollmentStatus)) {
      return NextResponse.json({ error: "Курс недоступен" }, { status: 403 });
    }

    if (!lesson.isFree && enrollmentStatus !== "active") {
      return NextResponse.json(
        { error: "Необходимо записаться на курс" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const validation = updateProgressSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const { completed, timeSpent } = validation.data;

    // The score is derived from graded submissions, never taken from the body:
    // `{"score": 100}` in a PATCH was enough to publish a perfect result that
    // no assignment backed up.
    const score = completed ? await computeLessonScore(userId, lessonId) : undefined;

    // Обновляем или создаём прогресс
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
        completed: completed ?? undefined,
        score: score ?? undefined,
        // Clients send the lesson length, not a delta. Incrementing added
        // that length again on every quiz submit and on "mark complete".
        ...(timeSpent ? { timeSpent } : {}),
        lastAccessed: new Date(),
      },
    });

    // Пересчитываем общий прогресс курса (parallel: lesson count + enrollment)
    const [courseData, completedLessons, enrollment] = await Promise.all([
      db.course.findUnique({
        where: { id: resolvedCourseId },
        select: {
          id: true,
          title: true,
          hasCertificate: true,
          modules: {
            select: {
              lessons: { select: { id: true } },
            },
          },
        },
      }),
      db.progress.count({
        where: {
          userId,
          lesson: { module: { courseId: resolvedCourseId } },
          completed: true,
        },
      }),
      db.enrollment.findUnique({
        where: {
          userId_courseId: { userId, courseId: resolvedCourseId },
        },
        select: { id: true, status: true },
      }),
    ]);

    const allLessonIds = courseData?.modules.flatMap((m: { lessons: { id: string }[] }) =>
      m.lessons.map((l: { id: string }) => l.id)
    ) ?? [];
    const courseProgress = allLessonIds.length > 0
      ? Math.round((completedLessons / allLessonIds.length) * 100)
      : 0;

    if (enrollment) {
      const wasAlreadyCompleted = enrollment.status === "completed";

      await db.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.enrollment.update({
          where: { id: enrollment.id },
          data: {
            progress: courseProgress,
            completedAt: courseProgress === 100 ? new Date() : null,
            status: courseProgress === 100 ? "completed" : "active",
          },
        });

        // Auto-create certificate on first-time completion (inside transaction to prevent duplicates)
        if (courseProgress === 100 && !wasAlreadyCompleted && courseData?.hasCertificate) {
          const existingCert = await tx.certificate.findUnique({
            where: { userId_courseId: { userId, courseId: resolvedCourseId } },
            select: { id: true },
          });

          if (!existingCert) {
            const year = new Date().getFullYear();
            const uniqueSuffix = crypto.randomUUID().slice(0, 8).toUpperCase();
            const certNumber = `${CERTIFICATE_PREFIX}-${year}-${uniqueSuffix}`;
            await tx.certificate.create({
              data: {
                userId,
                courseId: resolvedCourseId,
                certificateNumber: certNumber,
              },
            });
          }
        }
      });

      // Send notification + certificate email on first-time completion (outside transaction, fire-and-forget)
      if (courseProgress === 100 && !wasAlreadyCompleted) {
        createNotification({
          userId,
          type: "completion",
          title: "Курс пройден!",
          message: `Поздравляем! Вы завершили курс "${courseData?.title}"`,
          link: courseData ? `/course/${courseData.id}` : undefined,
        }).catch((err: unknown) => log.error("Failed to send completion notification", { error: err }));

        if (courseData?.hasCertificate && session.user.email) {
          const siteUrl = env.siteUrl;
          dispatchEmail({
            to: session.user.email,
            ...certificateEmail(
              session.user.name || "пользователь",
              courseData.title,
              `${siteUrl}/certificate/${courseData.id}`,
            ),
          }).catch((err: unknown) => log.error("Failed to send certificate email", { error: err }));
        }
      }
      // Achievements affected by lesson progress (start, bright-mind, ...)
      // and course completion (finish-line, marathoner, completionist).
      checkAchievementsInBackground(userId);
    }

    return NextResponse.json(
      {
        message: completed ? "Шаг пройден!" : "Прогресс обновлён",
        progress,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "courses/[id]/lessons/[lessonId] POST" });
  }
}
