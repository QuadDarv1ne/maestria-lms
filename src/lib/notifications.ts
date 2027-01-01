import { db } from "@/lib/db";
import { pushNotification } from "@/lib/sse";
import { sendPushToUserAsync } from "@/lib/web-push";

export type NotificationType = "enrollment" | "completion" | "achievement" | "review" | "payment" | "comment" | "system";

export interface CreateNotificationInput {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
}

export async function createNotification(input: CreateNotificationInput) {
  const notification = await db.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      message: input.message,
      link: input.link,
    },
  });

  pushNotification(input.userId, {
    id: notification.id,
    type: notification.type as NotificationType,
    title: notification.title,
    message: notification.message,
    read: notification.read,
    createdAt: notification.createdAt.getTime(),
    link: notification.link ?? undefined,
  });

  // Web Push for devices with an active subscription. Fire-and-forget and a
  // no-op when VAPID is not configured or the user has no subscriptions —
  // notification creation must never fail because push delivery did.
  sendPushToUserAsync(input.userId, {
    title: input.title,
    body: input.message,
    url: input.link,
    tag: notification.id,
  });

  return notification;
}
