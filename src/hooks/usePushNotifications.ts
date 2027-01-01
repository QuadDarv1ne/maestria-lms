"use client";

/**
 * Web Push subscription management for the client.
 *
 * State machine:
 * - `unsupported` — no service worker / PushManager / Notification API;
 * - `unconfigured` — the server answered 503 (no VAPID keys) → hide the UI;
 * - `denied` — the user blocked notifications in the browser;
 * - `ready` — subscription possible; `subscribed` reflects the current state.
 *
 * The VAPID public key is fetched lazily and cached for the session, so a
 * server without push credentials never shows a toggle.
 */

import { useCallback, useEffect, useState } from "react";
import { log } from "@/lib/logger";

export type PushState =
  | { status: "loading" }
  | { status: "unsupported" }
  | { status: "unconfigured" }
  | { status: "denied" }
  | { status: "ready"; subscribed: boolean; busy: boolean };

/** base64url (VAPID public key) → Uint8Array for pushManager.subscribe. */
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function getVapidPublicKey(): Promise<string | null> {
  const res = await fetch("/api/push/vapid-public-key");
  if (res.status === 503) return null;
  if (!res.ok) throw new Error(`vapid key fetch failed: ${res.status}`);
  const data = (await res.json()) as { publicKey?: string };
  return data.publicKey ?? null;
}

export function usePushNotifications() {
  const [state, setState] = useState<PushState>({ status: "loading" });

  // Initial probe: support + server configuration + current subscription.
  useEffect(() => {
    let cancelled = false;

    const probe = async () => {
      if (
        typeof window === "undefined" ||
        !("serviceWorker" in navigator) ||
        !("PushManager" in window) ||
        !("Notification" in window)
      ) {
        if (!cancelled) setState({ status: "unsupported" });
        return;
      }

      try {
        const publicKey = await getVapidPublicKey();
        if (cancelled) return;
        if (!publicKey) {
          setState({ status: "unconfigured" });
          return;
        }

        if (Notification.permission === "denied") {
          if (!cancelled) setState({ status: "denied" });
          return;
        }

        const registration = await navigator.serviceWorker.ready;
        if (cancelled) return;
        const existing = await registration.pushManager.getSubscription();
        if (cancelled) return;
        setState({
          status: "ready",
          subscribed: existing !== null,
          busy: false,
        });
      } catch (error: unknown) {
        log.debug("push probe failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!cancelled) setState({ status: "unsupported" });
      }
    };

    void probe();
    return () => {
      cancelled = true;
    };
  }, []);

  const subscribe = useCallback(async (): Promise<boolean> => {
    if (state.status !== "ready") return false;
    setState({ ...state, busy: true });

    try {
      const permission =
        Notification.permission === "granted"
          ? "granted"
          : await Notification.requestPermission();
      if (permission !== "granted") {
        setState({ status: "denied" });
        return false;
      }

      const publicKey = await getVapidPublicKey();
      if (!publicKey) {
        setState({ status: "unconfigured" });
        return false;
      }

      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });

      const json = subscription.toJSON();
      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
          userAgent: navigator.userAgent,
        }),
      });
      if (!res.ok && res.status !== 201) {
        throw new Error(`subscribe failed: ${res.status}`);
      }

      setState({ status: "ready", subscribed: true, busy: false });
      return true;
    } catch (error: unknown) {
      log.debug("push subscribe failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      setState({ ...state, busy: false });
      return false;
    }
  }, [state]);

  const unsubscribe = useCallback(async (): Promise<boolean> => {
    if (state.status !== "ready") return false;
    setState({ ...state, busy: true });

    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe();
        await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint }),
        }).catch(() => undefined);
      }
      setState({ status: "ready", subscribed: false, busy: false });
      return true;
    } catch (error: unknown) {
      log.debug("push unsubscribe failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      setState({ ...state, busy: false });
      return false;
    }
  }, [state]);

  return { state, subscribe, unsubscribe };
}