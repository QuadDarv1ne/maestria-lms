/**
 * Web Push (VAPID) — server side of browser notifications.
 *
 * Subscriptions are stored per device in `PushSubscription` (endpoint is the
 * unique push-service URL). Sending fans out to every subscription of a user
 * and prunes endpoints the push service rejects as gone (404/410), so the
 * table does not accumulate dead rows.
 *
 * The feature is opt-in by configuration: without VAPID_PUBLIC_KEY +
 * VAPID_PRIVATE_KEY + VAPID_SUBJECT everything here is a no-op and the
 * subscribe endpoints answer 503 — a deploy without push credentials must
 * not fail, and the client hides the toggle.
 */

import { setVapidDetails, sendNotification } from "web-push";
import { db } from "@/lib/db";
import { log } from "@/lib/logger";

export interface WebPushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** Resolve VAPID credentials from the environment; null when incomplete. */
export function getWebPushConfig(): WebPushConfig | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

export function isWebPushConfigured(): boolean {
  return getWebPushConfig() !== null;
}

let vapidConfiguredFor: string | null = null;

function ensureVapidDetails(): WebPushConfig {
  const config = getWebPushConfig();
  if (!config) {
    throw new Error("Web Push is not configured (VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT)");
  }
  // setVapidDetails is global state in web-push; re-apply only when the
  // credentials changed (tests rotate them, production never does).
  const fingerprint = `${config.publicKey}:${config.privateKey}:${config.subject}`;
  if (vapidConfiguredFor !== fingerprint) {
    setVapidDetails(config.subject, config.publicKey, config.privateKey);
    vapidConfiguredFor = fingerprint;
  }
  return config;
}

/** Test hook: forget the cached VAPID fingerprint. */
export function resetWebPushState(): void {
  vapidConfiguredFor = null;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
}

/**
 * Store (or refresh) a device subscription. Keyed by endpoint: the same
 * device re-subscribing (keys rotate) updates in place instead of piling up
 * duplicate rows that would deliver every notification twice.
 */
export async function saveSubscription(
  userId: string,
  input: PushSubscriptionInput,
): Promise<void> {
  await db.pushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: {
      userId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
    },
    update: {
      userId,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
    },
  });
}

/** Remove a subscription. Only deletes rows owned by `userId`. */
export async function removeSubscription(userId: string, endpoint: string): Promise<void> {
  await db.pushSubscription.deleteMany({ where: { userId, endpoint } });
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  icon?: string;
}

/** HTTP status codes that mean "this endpoint is gone — drop the row". */
function isGoneStatusCode(statusCode: number): boolean {
  return statusCode === 404 || statusCode === 410;
}

/**
 * Send a push to every subscription of one user. Expired endpoints
 * (404/410) are deleted; other failures are logged and otherwise ignored —
 * one dead device must not prevent delivery to the rest.
 *
 * Returns the number of successfully delivered pushes.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<number> {
  const subscriptions = await db.pushSubscription.findMany({ where: { userId } });
  if (subscriptions.length === 0) return 0;
  if (!isWebPushConfigured()) return 0;
  ensureVapidDetails();

  const body = JSON.stringify(payload);
  let delivered = 0;

  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          { TTL: 86_400 }, // a day: stale notifications are worse than none
        );
        delivered += 1;
      } catch (error: unknown) {
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? Number((error as { statusCode: unknown }).statusCode)
            : undefined;
        if (statusCode !== undefined && isGoneStatusCode(statusCode)) {
          await db.pushSubscription
            .deleteMany({ where: { id: sub.id } })
            .catch(() => undefined);
        } else {
          log.warn("web-push: delivery failed", {
            userId,
            statusCode: statusCode ?? null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }),
  );

  return delivered;
}

/**
 * Fire-and-forget variant for hot paths (notification creation): never
 * throws, never blocks the caller beyond starting the async work. On
 * serverless hosts the tail of an in-flight send may be cut off when the
 * response is flushed — acceptable for notifications, which also live in
 * the in-app feed and SSE channel.
 */
export function sendPushToUserAsync(userId: string, payload: PushPayload): void {
  if (!isWebPushConfigured()) return;
  void sendPushToUser(userId, payload).catch((error: unknown) => {
    log.warn("web-push: async send failed", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}