import { NextRequest, NextResponse } from "next/server";
import { db, Prisma } from "@/lib/db";
import { getAuthSession, requireAuth, authErrorResponse, requireAdmin, adminErrorResponse } from "@/lib/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { handleApiError } from "@/lib/api-errors";
import { log } from "@/lib/logger";
import { env } from "@/lib/env";
import { validateParams, uuidSchema } from "@/lib/request-validation";
import { redeemPromoCode } from "@/lib/promo-code";
import { z } from "zod";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("paymentUpdate", RATE_LIMITS.paymentUpdate);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;

  try {
    const { id } = await params;
    const paramCheck = validateParams({ id }, z.object({ id: uuidSchema }));
    if ("response" in paramCheck) return paramCheck.response;

    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    if (env.isDevelopment) {
      // In development, any authenticated user can simulate
    } else if (!requireAdmin(session)) {
      return adminErrorResponse();
    }

    const payment = await db.payment.findUnique({ where: { id } });

    if (!payment) {
      return NextResponse.json({ error: "Платёж не найден" }, { status: 404 });
    }

    if (payment.userId !== session.user.id && session.user.role !== "admin") {
      return NextResponse.json({ error: "Доступ запрещён" }, { status: 403 });
    }

    if (payment.status !== "pending") {
      return NextResponse.json({ error: "Платёж уже обработан" }, { status: 400 });
    }

    const result = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const updateResult = await tx.payment.updateMany({
        where: { id, status: "pending" },
        data: {
          status: "completed",
          transactionId: `sim_${Date.now()}`,
          updatedAt: new Date(),
        },
      });

      if (updateResult.count === 0) {
        return { alreadyCompleted: true };
      }

      // Only increment studentCount if enrollment is new
      const existingEnrollment = await tx.enrollment.findUnique({
        where: {
          userId_courseId: { userId: payment.userId, courseId: payment.courseId },
        },
      });

      if (!existingEnrollment) {
        await tx.course.updateMany({
          where: { id: payment.courseId },
          data: { studentCount: { increment: 1 } },
        });
      }

      await tx.enrollment.upsert({
        where: {
          userId_courseId: {
            userId: payment.userId,
            courseId: payment.courseId,
          },
        },
        create: {
          userId: payment.userId,
          courseId: payment.courseId,
          status: "active",
          progress: 0,
        },
        update: {
          status: "active",
        },
      });

      return { alreadyCompleted: false };
    });

    if (result.alreadyCompleted) {
      return NextResponse.json({ error: "Платёж уже обработан" }, { status: 400 });
    }

    // Mirror completePayment(): the promo code is redeemed only when the
    // payment actually completes, so a canceled pending payment never burns
    // the user's attempt. A repeated call hits alreadyCompleted above and
    // does not redeem again.
    if (payment.promoCodeId) {
      await redeemPromoCode(payment.promoCodeId, payment.userId).catch((err: unknown) =>
        log.error("Promo code redemption failed (simulated payment)", { paymentId: id, error: String(err) }),
      );
    }

    log.info("Payment simulated complete", {
      paymentId: id,
      userId: session.user.id,
      environment: env.isDevelopment ? "development" : "production",
    });

    return NextResponse.json({ message: "Платёж успешно завершён (тестовый режим)" });
  } catch (error: unknown) {
    return handleApiError(error, { route: "payments/[id]/simulate-complete" });
  }
}
