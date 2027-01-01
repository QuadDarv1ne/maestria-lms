import { NextRequest, NextResponse } from "next/server";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { handleApiError } from "@/lib/api-errors";
import { rateLimit } from "@/lib/rate-limit";
import { z } from "zod";
import {
  isWebPushConfigured,
  saveSubscription,
  removeSubscription,
  type PushSubscriptionInput,
} from "@/lib/web-push";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("pushSubscribe", {
  windowMs: 60_000,
  maxRequests: 20,
});

// Shape mirrors PushSubscriptionJSON from the browser: endpoint + keys.
const subscribeSchema = z.object({
  endpoint: z.string().url("endpoint must be an absolute URL"),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
  userAgent: z.string().max(500).optional(),
});

/**
 * POST /api/push/subscribe — store (or refresh) this device's subscription.
 * Body: { endpoint, keys: { p256dh, auth }, userAgent? }
 */
export async function POST(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    if (!isWebPushConfigured()) {
      return NextResponse.json(
        { error: "Web Push is not configured on this server" },
        { status: 503 },
      );
    }

    const body = await request.json().catch(() => null);
    const parsed = subscribeSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid subscription payload" },
        { status: 400 },
      );
    }

    const input: PushSubscriptionInput = {
      endpoint: parsed.data.endpoint,
      keys: parsed.data.keys,
      userAgent: parsed.data.userAgent,
    };
    await saveSubscription(session.user.id, input);

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error: unknown) {
    return handleApiError(error, { route: "push/subscribe POST" });
  }
}

/**
 * DELETE /api/push/subscribe — remove this device's subscription
 * (user turned notifications off, or the browser unsubscribed).
 * Body: { endpoint }
 */
export async function DELETE(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    const body = await request.json().catch(() => null);
    const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
    if (typeof endpoint !== "string" || endpoint.length === 0) {
      return NextResponse.json(
        { error: "endpoint is required" },
        { status: 400 },
      );
    }

    await removeSubscription(session.user.id, endpoint);
    // Idempotent: deleting an unknown endpoint is still a success — the
    // client's goal ("this device must not receive pushes") is achieved.
    return NextResponse.json({ ok: true });
  } catch (error: unknown) {
    return handleApiError(error, { route: "push/subscribe DELETE" });
  }
}