import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getAuthSession, requireAdmin, adminErrorResponse, authErrorResponse } from "@/lib/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { handleApiError } from "@/lib/api-errors";
import { createNotification } from "@/lib/notifications";
import { log } from "@/lib/logger";
import { validateBody, validateParams, uuidSchema } from "@/lib/request-validation";
import { AUDIT_ACTIONS, auditActorFromSession, recordAuditEvent } from "@/lib/audit-log";
import { completePayment } from "@/lib/payments/service";
import { z } from "zod";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("admin", RATE_LIMITS.admin);

const completeSchema = z.object({
  note: z.string().max(500).optional(),
});

function safeParseJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * PATCH /api/admin/payments/[id]/complete
 * Manually confirm a pending payment — primarily for BANK_TRANSFER, where the
 * money arrives by bank transfer and no provider webhook can confirm it.
 *
 * Reuses completePayment() so enrollment creation, studentCount accounting and
 * promo-code redemption behave exactly like the provider/webhook completion
 * path. The admin confirmation is recorded on the payment and in the audit log.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;

  const resolvedParams = await params;
  const paramCheck = validateParams({ id: resolvedParams.id }, z.object({ id: uuidSchema }));
  if ("response" in paramCheck) return paramCheck.response;

  const id = resolvedParams.id;

  try {
    const session = await getAuthSession();
    if (!requireAdmin(session)) {
      if (!session) return authErrorResponse();
      return adminErrorResponse();
    }

    const body = validateBody(await request.json().catch(() => ({})), completeSchema);
    if ("response" in body) return body.response;
    const { note } = body.data;

    const payment = await db.payment.findUnique({
      where: { id },
      include: {
        course: { select: { id: true, title: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });

    if (!payment) {
      return NextResponse.json({ error: "Платёж не найден" }, { status: 404 });
    }

    if (payment.status !== "pending") {
      return NextResponse.json(
        { error: `Нельзя подтвердить платёж со статусом: ${payment.status}` },
        { status: 409 },
      );
    }

    const transactionId = payment.transactionId ?? `manual_${Date.now()}`;
    const result = await completePayment(payment.id, transactionId);

    if (result.alreadyCompleted) {
      return NextResponse.json(
        { error: "Платёж уже обработан" },
        { status: 409 },
      );
    }

    // Record who confirmed it and why. completePayment() writes the status and
    // transaction id; here we only append the admin trail to paymentData.
    const existingData = payment.paymentData ? safeParseJson(payment.paymentData) : {};
    await db.payment.update({
      where: { id },
      data: {
        paymentData: JSON.stringify({
          ...existingData,
          confirmedBy: session.user.id,
          confirmedAt: new Date().toISOString(),
          note: note ?? null,
        }),
      },
    });

    createNotification({
      userId: payment.userId,
      type: "payment",
      title: "Оплата подтверждена",
      message: `Оплата курса "${payment.course.title}" подтверждена. Доступ открыт.`,
      link: `/course/${payment.courseId}`,
    }).catch((err: unknown) =>
      log.error("Failed to send payment confirmation notification", { error: err }),
    );

    log.info("Payment manually completed by admin", {
      paymentId: payment.id,
      adminId: session.user.id,
      method: payment.paymentMethod,
      amount: payment.amount,
    });

    await recordAuditEvent({
      action: AUDIT_ACTIONS.paymentComplete,
      actor: auditActorFromSession(session),
      entityType: "payment",
      entityId: payment.id,
      targetLabel: payment.course.title,
      metadata: {
        amount: payment.amount,
        currency: payment.currency,
        method: payment.paymentMethod,
        userId: payment.userId,
        note: note ?? null,
      },
      request,
    });

    return NextResponse.json({
      message: "Платёж подтверждён",
      payment: {
        id: payment.id,
        status: "completed",
        amount: payment.amount,
        currency: payment.currency,
      },
    });
  } catch (error: unknown) {
    return handleApiError(error, { route: "admin/payments/[id]/complete PATCH" });
  }
}
