"use client";

import { BellRing, BellOff } from "lucide-react";
import { useAppStore } from "@/lib/store";
import { t } from "@/lib/i18n";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";

/**
 * Push notifications toggle for the notifications page.
 *
 * Renders nothing when the browser lacks the APIs or the server has no VAPID
 * keys — a toggle that cannot work would only produce dead clicks. When
 * permission was denied by the browser, the switch is disabled and the card
 * explains that the setting lives in the browser's site settings.
 */
export function PushNotificationsToggle() {
  const locale = useAppStore((s) => s.locale);
  const { state, subscribe, unsubscribe } = usePushNotifications();

  if (state.status === "loading" || state.status === "unsupported" || state.status === "unconfigured") {
    return null;
  }

  const denied = state.status === "denied";
  const subscribed = state.status === "ready" && state.subscribed;
  const busy = state.status === "ready" && state.busy;

  const handleToggle = (checked: boolean) => {
    if (busy || denied) return;
    if (checked) {
      void subscribe();
    } else {
      void unsubscribe();
    }
  };

  return (
    <Card className="border-0 shadow-sm mb-6">
      <CardContent className="p-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-10 h-10 shrink-0 rounded-lg flex items-center justify-center ${
              subscribed
                ? "bg-linear-to-br from-blue-700 to-violet-600"
                : "bg-gray-100 dark:bg-gray-800"
            }`}
          >
            {subscribed ? (
              <BellRing className="w-5 h-5 text-white" />
            ) : (
              <BellOff className="w-5 h-5 text-gray-400" />
            )}
          </div>
          <div className="min-w-0">
            <p className="font-medium text-sm">
              {t("notifications.push.title", locale)}
            </p>
            <p className="text-muted-foreground text-xs">
              {denied
                ? t("notifications.push.denied", locale)
                : t("notifications.push.description", locale)}
            </p>
          </div>
        </div>
        <Switch
          checked={subscribed}
          disabled={denied || busy}
          onCheckedChange={handleToggle}
          aria-label={t("notifications.push.title", locale)}
        />
      </CardContent>
    </Card>
  );
}