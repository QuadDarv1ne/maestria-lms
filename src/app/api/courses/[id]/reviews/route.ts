import { NextRequest, NextResponse } from "next/server";
import { db, Prisma } from "@/lib/db";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { createNotification } from "@/lib/notifications";
import { checkAchievementsInBackground } from "@/lib/achievement-awards";
import { handleApiError } from "@/lib/api-errors";
import { log } from "@/lib/logger";
import { parsePagination } from "@/lib/utils";
import { dispatchEmail } from "@/lib/email-dispatch";
import { reviewNotificationEmail } from "@/lib/emails";
import { env } from "@/lib/env";
import { z } from "zod";
import { sanitizeContent } from "@/lib/sanitize";
import { validateParams, idOrSlugSchema } from "@/lib/request-validation";

export const runtime = "nodejs";

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5, "Оценка должна быть числом от 1 до 5"),
  comment: z.string().max(500, "Комментарий не должен превышать 500 символов").optional().nullable(),
});

const checkPostRateLimit = rateLimit("review", RATE_LIMITS.review);
const checkGetRateLimit = rateLimit("reviewGet", RATE_LIMITS.default);

// GET: Get paginated reviews for a course
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkGetRateLimit(request);
  if (blocked) return blocked;
  try {
    const { id: courseId } = await params;
    const paramCheck = validateParams({ id: courseId }, z.object({ id: idOrSlugSchema }));
    if ("response" in paramCheck) return paramCheck.response;

    // Check if course exists (support both ID and slug)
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

    // Use resolved course.id for all DB operations
    const resolvedCourseId = course.id;

    // Parse pagination params
    const { searchParams } = new URL(request.url);
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 10, maxLimit: 50 });

    // Fetch reviews, total count and rating distribution in parallel
    const [reviews, total, distributionRows] = await Promise.all([
      db.review.findMany({
        where: { courseId: resolvedCourseId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              image: true,
            },
          },
        },
      }),
      db.review.count({
        where: { courseId: resolvedCourseId },
      }),
      db.review.groupBy({
        by: ["rating"],
        where: { courseId: resolvedCourseId },
        _count: { rating: true },
      }),
    ]);

    const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const row of distributionRows) {
      distribution[row.rating] = row._count.rating;
    }

    return NextResponse.json(
      {
        reviews,
        distribution,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "courses/[id]/reviews GET" });
  }
}

// POST: Submit a new review or update an existing one
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkPostRateLimit(request);
  if (blocked) return blocked;
  try {
    const { id: courseId } = await params;
    const paramCheck = validateParams({ id: courseId }, z.object({ id: idOrSlugSchema }));
    if ("response" in paramCheck) return paramCheck.response;

    // Check authentication
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const userId = session.user.id;

    // Parse and validate request body
    const body = await request.json();
    const validation = reviewSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const { rating, comment } = validation.data;

    // Check if course exists (support both ID and slug)
    const course = await db.course.findFirst({
      where: { OR: [{ id: courseId }, { slug: courseId }] },
      select: { id: true, rating: true, reviewCount: true, title: true, teacherId: true },
    });

    if (!course) {
      return NextResponse.json(
        { error: "Курс не найден" },
        { status: 404 }
      );
    }

    // Use resolved course.id for all DB operations
    const resolvedCourseId = course.id;

    // Check if user is enrolled in the course
    const enrollment = await db.enrollment.findUnique({
      where: {
        userId_courseId: {
          userId,
          courseId: resolvedCourseId,
        },
      },
    });

    if (!enrollment || enrollment.status === "cancelled") {
      return NextResponse.json(
        { error: "Вы не записаны на этот курс" },
        { status: 403 }
      );
    }

    // Wrap review creation/update AND rating recalculation in a single transaction
    // to prevent race conditions when multiple requests arrive concurrently.
    const result = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      // Check for existing review INSIDE the transaction to prevent race conditions
      const existing = await tx.review.findUnique({
        where: {
          userId_courseId: {
            userId,
            courseId: resolvedCourseId,
          },
        },
      });

      let r;

      if (existing) {
        // Update existing review
        r = await tx.review.update({
          where: { id: existing.id },
          data: {
            rating,
            comment: comment ? sanitizeContent(comment.trim()) : null,
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        });
      } else {
        // Create new review
        r = await tx.review.create({
          data: {
            userId,
            courseId: resolvedCourseId,
            rating,
            comment: comment ? sanitizeContent(comment.trim()) : null,
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        });
      }

      // Recalculate course rating average and review count (inside transaction)
      const stats = await tx.review.aggregate({
        where: { courseId: resolvedCourseId },
        _avg: { rating: true },
        _count: { rating: true },
      });

      await tx.course.update({
        where: { id: resolvedCourseId },
        data: {
          rating: stats._avg.rating ?? 0,
          reviewCount: stats._count.rating,
        },
      });

      return { review: r, wasUpdated: !!existing };
    });

    // Send notification for new review (not for updates)
    if (!result.wasUpdated && course.teacherId) {
      createNotification({
        userId: course.teacherId,
        type: "review",
        title: "Новый отзыв",
        message: `Студент оставил отзыв на курс "${course.title}"`,
        link: `/course/${resolvedCourseId}`,
      }).catch((err: unknown) => log.error("Failed to send review notification", { error: err }));

      // Send email to the teacher about the new review
      const teacher = await db.user.findUnique({
        where: { id: course.teacherId },
        select: { id: true, name: true, email: true, emailVerified: true },
      });
      if (teacher?.email && teacher.emailVerified) {
        dispatchEmail({
          to: teacher.email,
          ...reviewNotificationEmail(
            teacher.name || "преподаватель",
            course.title,
            `${env.siteUrl}/course/${resolvedCourseId}`,
          ),
        }).catch((err: unknown) => log.error("Failed to send review notification email", { error: err }));
      }
    }

    // Achievements affected by a new review (mentor) — reviews are user-scoped
    // stats, the review author is the one whose achievements change.
    if (!result.wasUpdated) {
      checkAchievementsInBackground(userId);
    }

    return NextResponse.json(
      {
        review: result.review,
        updated: result.wasUpdated,
      },
      { status: result.wasUpdated ? 200 : 201 }
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "courses/[id]/reviews POST" });
  }
}
