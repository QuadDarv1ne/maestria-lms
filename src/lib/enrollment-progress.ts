import { db } from "@/lib/db";
import type { Prisma } from "@/lib/db";

/**
 * Statuses whose `progress` mirrors the real lesson completion count. A
 * cancelled enrollment is deliberately absent: it has no access to the course,
 * and rewriting its numbers would resurrect statistics for a withdrawn student.
 */
const RECOMPUTED_STATUSES = ["active", "paused", "completed"] as const;

export interface ProgressRecomputeResult {
  /** Lessons in the course after the change (the new denominator). */
  totalLessons: number;
  /** Enrollments looked at. */
  checked: number;
  /** Enrollments whose stored numbers actually changed. */
  updated: number;
}

type Client = typeof db | Prisma.TransactionClient;

/**
 * Recompute the stored progress percentage for every enrollment of a course.
 *
 * `Enrollment.progress` is a denormalised copy of
 * `completed lessons / total lessons`. Two routes recompute it for a single
 * student when a lesson is finished, and `enroll` restores it when a cancelled
 * enrollment is reactivated — but nothing recomputed it when the *denominator*
 * changed. So an admin who added five lessons to a course left every student
 * who was at 100% sitting on a stale 100%: the course was no longer complete,
 * the dashboard said it was, and the certificate had already been issued.
 * Removing lessons was wrong in the other direction — deleting five unstarted
 * lessons turned "5 of 10" into "5 of 5" and marked those students finished.
 *
 * Cost: three queries regardless of student count (lesson count, one `groupBy`
 * over completed `Progress` rows, the enrollment list), then one `updateMany`
 * per distinct new value. Mutating the course structure is a rare, synchronous
 * admin action, so doing it inline is cheaper than a background job that would
 * leave the numbers wrong until it runs.
 *
 * Certificates are NOT issued or revoked here. A structure change that pushes
 * a student to 100% is not that student finishing the course, and silently
 * printing a diploma would be far worse than a missing one; issuance stays on
 * the paths where a lesson is actually completed.
 */
export async function recomputeCourseEnrollmentProgress(
  courseId: string,
  client: Client = db,
): Promise<ProgressRecomputeResult> {
  const [totalLessons, completedRows, enrollments] = await Promise.all([
    client.lesson.count({ where: { module: { courseId } } }),
    client.progress.groupBy({
      by: ["userId"],
      where: { completed: true, lesson: { module: { courseId } } },
      _count: { userId: true },
    }),
    client.enrollment.findMany({
      where: { courseId, status: { in: [...RECOMPUTED_STATUSES] } },
      select: { id: true, userId: true, progress: true, status: true },
    }),
  ]);

  // Only users with at least one completed lesson appear in the groupBy, so a
  // missing row means zero.
  const completedByUser = new Map<string, number>(
    completedRows.map((row: { userId: string; _count: { userId: number } }) => [
      row.userId,
      row._count.userId,
    ]),
  );

  const now = new Date();
  // Bucketed by the values being written, so one `updateMany` covers every
  // enrollment sharing them instead of one UPDATE per student.
  const buckets = new Map<
    string,
    { ids: string[]; data: Prisma.EnrollmentUpdateInput }
  >();

  for (const enrollment of enrollments) {
    const completed = completedByUser.get(enrollment.userId) ?? 0;
    const progress =
      totalLessons > 0 ? Math.round((completed / totalLessons) * 100) : 0;
    const status = progress === 100 ? "completed" : "active";

    if (enrollment.progress === progress && enrollment.status === status) {
      continue;
    }

    // progress === 100 with a different stored status means the row was not
    // "completed" before, so it has no completion date worth preserving.
    const data: Prisma.EnrollmentUpdateInput = {
      progress,
      status,
      completedAt: progress === 100 ? now : null,
    };
    const key = `${progress}|${status}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.ids.push(enrollment.id);
    } else {
      buckets.set(key, { ids: [enrollment.id], data });
    }
  }

  let updated = 0;
  for (const bucket of buckets.values()) {
    const result = await client.enrollment.updateMany({
      where: { id: { in: bucket.ids } },
      data: bucket.data,
    });
    updated += result.count;
  }

  return {
    totalLessons,
    checked: enrollments.length,
    updated,
  };
}
