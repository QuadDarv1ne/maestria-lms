// @vitest-environment node
/**
 * Route-level tests for PATCH /api/admin/payments/[id]/complete — manual
 * confirmation of a pending payment (BANK_TRANSFER by invoice).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  mockDb,
  mockGetAuthSession,
  mockCompletePayment,
  mockCreateNotification,
  mockRecordAuditEvent,
  mockHandleApiError,
} = vi.hoisted(() => ({
  mockDb: {
    payment: { findUnique: vi.fn(), update: vi.fn() },
  },
  mockGetAuthSession: vi.fn(),
  mockCompletePayment: vi.fn(),
  mockCreateNotification: vi.fn(),
  mockRecordAuditEvent: vi.fn(),
  mockHandleApiError: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: mockDb, Prisma: {} }));

vi.mock("@/lib/auth", () => ({
  getAuthSession: mockGetAuthSession,
  requireAdmin: (session: { user?: { role?: string } } | null) =>
    session?.user?.role === "admin",
  authErrorResponse: () =>
    new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
  adminErrorResponse: () =>
    new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: () => () => null,
  RATE_LIMITS: { admin: { windowMs: 60_000, maxRequests: 100 } },
}));

vi.mock("@/lib/api-errors", () => ({
  handleApiError: (...args: unknown[]) => mockHandleApiError(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/notifications", () => ({
  createNotification: (...args: unknown[]) => mockCreateNotification(...args),
}));

vi.mock("@/lib/audit-log", () => ({
  AUDIT_ACTIONS: { paymentComplete: "payment.complete" },
  auditActorFromSession: () => ({ id: "admin-1" }),
  recordAuditEvent: (...args: unknown[]) => mockRecordAuditEvent(...args),
}));

vi.mock("@/lib/payments/service", () => ({
  completePayment: (...args: unknown[]) => mockCompletePayment(...args),
}));

import { PATCH } from "@/app/api/admin/payments/[id]/complete/route";

const PAYMENT_ID = "3091d982-ad60-46f7-b641-b038fff1988e";

const payment = {
  id: PAYMENT_ID,
  userId: "user-1",
  courseId: "course-1",
  amount: 8490,
  currency: "RUB",
  status: "pending",
  paymentMethod: "bank_transfer",
  transactionId: `bank_${PAYMENT_ID}`,
  paymentData: JSON.stringify({ method: "BANK_TRANSFER" }),
  course: { id: "course-1", title: "Machine Learning" },
  user: { id: "user-1", name: "Demo", email: "demo@maestria.lms" },
};

function makeRequest(body?: unknown): NextRequest {
  return new NextRequest(
    `http://localhost/api/admin/payments/${PAYMENT_ID}/complete`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

function callRoute(request: NextRequest) {
  return PATCH(request, { params: Promise.resolve({ id: PAYMENT_ID }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "admin-1", role: "admin" } });
  mockDb.payment.findUnique.mockResolvedValue({ ...payment });
  mockDb.payment.update.mockResolvedValue({ ...payment, status: "completed" });
  mockCompletePayment.mockResolvedValue({ alreadyCompleted: false });
  mockCreateNotification.mockResolvedValue({ id: "n-1" });
  mockRecordAuditEvent.mockResolvedValue(undefined);
});

describe("PATCH /api/admin/payments/[id]/complete", () => {
  it("returns 401 when there is no session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(401);
    expect(mockCompletePayment).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-admin user", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u", role: "teacher" } });
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(403);
  });

  it("returns 400 for an invalid payment id", async () => {
    const res = await PATCH(makeRequest({}), {
      params: Promise.resolve({ id: "not-a-uuid" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 when the payment does not exist", async () => {
    mockDb.payment.findUnique.mockResolvedValue(null);
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(404);
  });

  it("returns 409 when the payment is not pending", async () => {
    mockDb.payment.findUnique.mockResolvedValue({ ...payment, status: "completed" });
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(409);
    expect(mockCompletePayment).not.toHaveBeenCalled();
  });

  it("returns 409 when completePayment reports it was already processed", async () => {
    mockCompletePayment.mockResolvedValue({ alreadyCompleted: true });
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(409);
  });

  it("completes a pending payment and records the admin trail", async () => {
    const res = await callRoute(makeRequest({ note: "Paid by invoice" }));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.payment).toMatchObject({ id: PAYMENT_ID, status: "completed" });

    expect(mockCompletePayment).toHaveBeenCalledWith(PAYMENT_ID, payment.transactionId);

    // Admin confirmation is merged into paymentData, keeping prior keys.
    const updateArg = mockDb.payment.update.mock.calls[0][0];
    const stored = JSON.parse(updateArg.data.paymentData);
    expect(stored).toMatchObject({
      method: "BANK_TRANSFER",
      confirmedBy: "admin-1",
      note: "Paid by invoice",
    });
    expect(typeof stored.confirmedAt).toBe("string");

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "payment.complete",
        entityId: PAYMENT_ID,
      }),
    );
  });

  it("tolerates corrupted paymentData JSON", async () => {
    mockDb.payment.findUnique.mockResolvedValue({ ...payment, paymentData: "{oops" });
    const res = await callRoute(makeRequest({}));
    expect(res.status).toBe(200);
    const updateArg = mockDb.payment.update.mock.calls[0][0];
    expect(() => JSON.parse(updateArg.data.paymentData)).not.toThrow();
  });
});
