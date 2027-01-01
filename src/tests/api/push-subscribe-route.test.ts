// @vitest-environment node
/**
 * Route-level tests for /api/push/subscribe and /api/push/vapid-public-key.
 *
 * The subscribe endpoints are user-scoped: a session is required, the payload
 * is validated, and DELETE is idempotent (removing an unknown endpoint still
 * succeeds — the client's goal is "this device must not receive pushes").
 * Both answer 503 when the server has no VAPID credentials.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockSave, mockRemove, mockIsConfigured, mockGetConfig, mockHandleApiError } =
  vi.hoisted(() => ({
    mockSave: vi.fn(),
    mockRemove: vi.fn(),
    mockIsConfigured: vi.fn(),
    mockGetConfig: vi.fn(),
    mockHandleApiError: vi.fn(),
  }));

vi.mock("@/lib/web-push", () => ({
  isWebPushConfigured: () => mockIsConfigured(),
  getWebPushConfig: () => mockGetConfig(),
  saveSubscription: (...args: unknown[]) => mockSave(...args),
  removeSubscription: (...args: unknown[]) => mockRemove(...args),
}));

vi.mock("@/lib/auth", () => ({
  getAuthSession: vi.fn(),
  requireAuth: vi.fn(
    (session: { user?: { id?: string } } | null) =>
      !!session?.user && typeof session.user.id === "string" && session.user.id.length > 0,
  ),
  authErrorResponse: vi.fn(
    () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
  ),
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: () => () => null,
}));

vi.mock("@/lib/api-errors", () => ({
  handleApiError: (...args: unknown[]) => mockHandleApiError(...args),
}));

import { POST, DELETE } from "@/app/api/push/subscribe/route";
import { GET as GET_VAPID } from "@/app/api/push/vapid-public-key/route";
import { getAuthSession } from "@/lib/auth";

const mockGetAuthSession = vi.mocked(getAuthSession);

function post(body: unknown) {
  return new NextRequest("http://localhost/api/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function del(body: unknown) {
  return new NextRequest("http://localhost/api/push/subscribe", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const validSubscription = {
  endpoint: "https://push.example/abc",
  keys: { p256dh: "p256dh-value", auth: "auth-value" },
  userAgent: "Mozilla/5.0",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "u1", role: "student" },
  } as never);
  mockIsConfigured.mockReturnValue(true);
  mockGetConfig.mockReturnValue({
    publicKey: "pub",
    privateKey: "priv",
    subject: "mailto:a@b.c",
  });
  mockSave.mockResolvedValue(undefined);
  mockRemove.mockResolvedValue(undefined);
  mockHandleApiError.mockReturnValue(
    new Response(JSON.stringify({ error: "internal" }), { status: 500 }),
  );
});

describe("POST /api/push/subscribe", () => {
  it("stores the subscription for the authenticated user", async () => {
    const response = await POST(post(validSubscription));

    expect(response.status).toBe(201);
    expect(mockSave).toHaveBeenCalledWith("u1", {
      endpoint: validSubscription.endpoint,
      keys: validSubscription.keys,
      userAgent: "Mozilla/5.0",
    });
  });

  it("answers 401 without a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const response = await POST(post(validSubscription));
    expect(response.status).toBe(401);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("answers 503 when VAPID is not configured", async () => {
    mockIsConfigured.mockReturnValue(false);
    const response = await POST(post(validSubscription));
    expect(response.status).toBe(503);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("answers 400 for a non-URL endpoint", async () => {
    const response = await POST(
      post({ ...validSubscription, endpoint: "not-a-url" }),
    );
    expect(response.status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("answers 400 when keys are missing", async () => {
    const response = await POST(
      post({ endpoint: validSubscription.endpoint, keys: {} }),
    );
    expect(response.status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("answers 400 for invalid JSON", async () => {
    const request = new NextRequest("http://localhost/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("accepts a subscription without userAgent", async () => {
    const { userAgent: _drop, ...rest } = validSubscription;
    const response = await POST(post(rest));
    expect(response.status).toBe(201);
    expect(mockSave).toHaveBeenCalledWith("u1", {
      endpoint: rest.endpoint,
      keys: rest.keys,
      userAgent: undefined,
    });
  });
});

describe("DELETE /api/push/subscribe", () => {
  it("removes the subscription scoped to the user", async () => {
    const response = await DELETE(del({ endpoint: validSubscription.endpoint }));
    expect(response.status).toBe(200);
    expect(mockRemove).toHaveBeenCalledWith("u1", validSubscription.endpoint);
  });

  it("answers 401 without a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const response = await DELETE(del({ endpoint: validSubscription.endpoint }));
    expect(response.status).toBe(401);
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("answers 400 when endpoint is missing", async () => {
    const response = await DELETE(del({}));
    expect(response.status).toBe(400);
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("is idempotent for an unknown endpoint", async () => {
    // deleteMany matches nothing — still a success.
    const response = await DELETE(del({ endpoint: "https://push.example/gone" }));
    expect(response.status).toBe(200);
  });
});

describe("GET /api/push/vapid-public-key", () => {
  it("returns the public key", async () => {
    const response = await GET_VAPID();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.publicKey).toBe("pub");
  });

  it("answers 503 when not configured", async () => {
    mockGetConfig.mockReturnValue(null);
    const response = await GET_VAPID();
    expect(response.status).toBe(503);
  });
});