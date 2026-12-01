import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getAuthSession } from "@/lib/auth";

export type LessonAccessData = {
  lessonId: string;
  courseId: string;
  isEnrolled: boolean;
  isFree: boolean;
  courseTeacherId: string | null;
  courseTitle: string;
  isPublished: boolean;
};

export type LessonAccessResult =
  | { data: LessonAccessData }
  | { response: NextResponse };

type ResolvedContext = {
  course: { id: string; teacherId: string | null; title: string; isPublished: boolean };
  lessonId: string;
  isFree: boolean;
};

const lessonNotFound = () =>
  NextResponse.json({ error: "Шаг не найден" }, { status: 404 });

/**
 * Resolve a lesson inside a course (supports UUID or slug for the course).
 * Returns an error response when the course or lesson is missing.
 */
async function resolveCourseLesson(courseIdOrSlug: string, lessonId: string): Promise<ResolvedContext | null> {
  const course = await db.course.findFirst({
    where: { OR: [{ id: courseIdOrSlug }, { slug: courseIdOrSlug }] },
    select: { id: true, teacherId: true, title: true, isPublished: true },
  });

  if (!course) return null;

  const lesson = await db.lesson.findUnique({
    where: { id: lessonId },
    include: { module: { select: { courseId: true } } },
  });

  if (!lesson || !lesson.module || lesson.module.courseId !== course.id) return null;

  return {
    course: {
      id: course.id,
      teacherId: course.teacherId,
      title: course.title,
      isPublished: course.isPublished,
    },
    lessonId: lesson.id,
    isFree: lesson.isFree,
  };
}

export type CourseGate = {
  id: string;
  teacherId: string | null;
  isPublished: boolean;
};

/**
 * Whether an unpublished course may still be read by this user.
 *
 * `isPublished: false` is a draft: it is not in the catalogue, `enroll` refuses
 * it, and `GET /api/courses/[id]` already answers 403 for anyone without a
 * right to see it. The lesson endpoints skipped that check, so guessing a
 * lesson UUID was enough to read a draft's material, leave comments and — for
 * `isFree` lessons — record `Progress` rows for a course that does not exist
 * publicly.
 *
 * The allow-list mirrors the course detail route: admins, the course's own
 * teacher (who is editing the draft), and students holding a non-cancelled
 * enrollment — they paid or were invited before the course was pulled back into
 * draft, and locking them out mid-course would be the worse bug.
 *
 * Exported because the lesson routes resolve the course themselves and cannot
 * go through `resolveLessonAccess` without a second round of queries.
 */
export function canViewUnpublishedCourse(
  course: CourseGate,
  session: Awaited<ReturnType<typeof getAuthSession>>,
  enrollmentStatus: string | null,
): boolean {
  if (course.isPublished) return true;
  if (!session?.user) return false;
  if (session.user.role === "admin" || course.teacherId === session.user.id) {
    return true;
  }
  return enrollmentStatus !== null && enrollmentStatus !== "cancelled";
}

async function getEnrollmentStatus(
  userId: string,
  courseId: string,
): Promise<string | null> {
  const enrollment = await db.enrollment.findUnique({
    where: { userId_courseId: { userId, courseId } },
    select: { status: true },
  });
  return enrollment?.status ?? null;
}

/**
 * Resolve access to a lesson for the current user: enrolled users and free
 * lessons are allowed, as well as the course teacher and admins.
 * Returns a NextResponse error when the lesson is missing or locked.
 */
export async function resolveLessonAccess(
  courseId: string,
  lessonId: string,
): Promise<LessonAccessResult> {
  const ctx = await resolveCourseLesson(courseId, lessonId);
  if (!ctx) return { response: lessonNotFound() };

  const session = await getAuthSession();
  const enrollmentStatus = session?.user
    ? await getEnrollmentStatus(session.user.id, ctx.course.id)
    : null;
  const isEnrolled = enrollmentStatus === "active";

  const isManager = session?.user
    ? session.user.role === "admin" || ctx.course.teacherId === session.user.id
    : false;

  // Drafts are checked before the free/paid split, otherwise an `isFree`
  // lesson of a draft would answer 200 and let anyone read it.
  if (!canViewUnpublishedCourse(ctx.course, session, enrollmentStatus)) {
    return {
      response: NextResponse.json({ error: "Курс недоступен" }, { status: 403 }),
    };
  }

  if (!ctx.isFree && !isEnrolled && !isManager) {
    return {
      response: NextResponse.json(
        { error: "Запишитесь на курс для доступа к этому материалу" },
        { status: 403 },
      ),
    };
  }

  return {
    data: {
      lessonId: ctx.lessonId,
      courseId: ctx.course.id,
      isEnrolled,
      isFree: ctx.isFree,
      courseTeacherId: ctx.course.teacherId,
      courseTitle: ctx.course.title,
      isPublished: ctx.course.isPublished,
    },
  };
}

/**
 * Resolve a lesson for management purposes (upload/delete attachments).
 * Only the course teacher or an admin may manage. The caller is responsible
 * for authentication (returns 403/404 otherwise).
 */
export async function resolveLessonManageAccess(
  courseId: string,
  lessonId: string,
): Promise<LessonAccessResult> {
  const ctx = await resolveCourseLesson(courseId, lessonId);
  if (!ctx) return { response: lessonNotFound() };

  const session = await getAuthSession();
  if (!session?.user) {
    return { response: lessonNotFound() };
  }

  const isManager =
    session.user.role === "admin" || ctx.course.teacherId === session.user.id;

  if (!isManager) {
    return {
      response: NextResponse.json(
        { error: "Нет прав для управления файлами урока" },
        { status: 403 },
      ),
    };
  }

  return {
    data: {
      lessonId: ctx.lessonId,
      courseId: ctx.course.id,
      isEnrolled: false,
      isFree: ctx.isFree,
      courseTeacherId: ctx.course.teacherId,
      courseTitle: ctx.course.title,
      isPublished: ctx.course.isPublished,
    },
  };
}
