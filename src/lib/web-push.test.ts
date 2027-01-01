// @vitest-environment node
/**
 * Unit tests for the Web Push library: configuration resolution, subscription
 * storage (upsert keyed by endpoint), and delivery with pruning of dead
 * endpoints (404/410) while other failures are tolerated.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDb, mockSendNotification, mockSetVapidDetails } = vi.hoisted(() => ({
  mockDb: {
    pushSubscription: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
      findMany: vi.fn(),
    },
  },
  mockSendNotification: vi.fn(),
  mockSetVapidDetails: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: mockDb }));
vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("web-push", () => ({
  setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

import {
  getWebPushConfig,
  isWebPushConfigured,
  saveSubscription,
  removeSubscription,
  sendPushToUser,
  sendPushToUserAsync,
  resetWebPushState,
} from "@/lib/web-push";

const VAPID = {
  VAPID_PUBLIC_KEY: "BEl62iUYgUivxIkv69yViEuiGBQtJ-ynhWsm38fm5N4",
  VAPID_PRIVATE_KEY: "test-private-key",
  VAPID_SUBJECT: "mailto:admin@example.com",
};

function setVapidEnv() {
  for (const [key, value] of Object.entries(VAPID)) {
    process.env[key] = value;
  }
}

function clearVapidEnv() {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearVapidEnv();
  resetWebPushState();
  // The library chains .catch() on deleteMany — the mock must return a promise.
  mockDb.pushSubscription.deleteMany.mockResolvedValue({ count: 0 });
});

describe("getWebPushConfig", () => {
  it("returns null when no VAPID vars are set", () => {
    expect(getWebPushConfig()).toBeNull();
    expect(isWebPushConfigured()).toBe(false);
  });

  it("returns null when any single var is missing", () => {
    process.env.VAPID_PUBLIC_KEY = VAPID.VAPID_PUBLIC_KEY;
    process.env.VAPID_PRIVATE_KEY = VAPID.VAPID_PRIVATE_KEY;
    // VAPID_SUBJECT missing
    expect(getWebPushConfig()).toBeNull();
  });

  it("returns the full config when all three are set", () => {
    setVapidEnv();
    expect(getWebPushConfig()).toEqual({
      publicKey: VAPID.VAPID_PUBLIC_KEY,
      privateKey: VAPID.VAPID_PRIVATE_KEY,
      subject: VAPID.VAPID_SUBJECT,
    });
    expect(isWebPushConfigured()).toBe(true);
  });

  it("treats whitespace-only values as unset", () => {
    process.env.VAPID_PUBLIC_KEY = "   ";
    process.env.VAPID_PRIVATE_KEY = VAPID.VAPID_PRIVATE_KEY;
    process.env.VAPID_SUBJECT = VAPID.VAPID_SUBJECT;
    expect(getWebPushConfig()).toBeNull();
  });
});

describe("saveSubscription", () => {
  it("upserts keyed by endpoint and truncates long user agents", async () => {
    await saveSubscription("u1", {
      endpoint: "https://push.example/abc",
      keys: { p256dh: "p", auth: "a" },
      userAgent: "x".repeat(500),
    });

    expect(mockDb.pushSubscription.upsert).toHaveBeenCalledWith({
      where: { endpoint: "https://push.example/abc" },
      create: {
        userId: "u1",
        endpoint: "https://push.example/abc",
        p256dh: "p",
        auth: "a",
        userAgent: "x".repeat(300),
      },
      update: {
        userId: "u1",
        p256dh: "p",
        auth: "a",
        userAgent: "x".repeat(300),
      },
    });
  });

  it("stores null userAgent when absent", async () => {
    await saveSubscription("u1", {
      endpoint: "https://push.example/abc",
      keys: { p256dh: "p", auth: "a" },
    });
    const call = mockDb.pushSubscription.upsert.mock.calls[0][0];
    expect(call.create.userAgent).toBeNull();
  });
});

describe("removeSubscription", () => {
  it("deletes only rows owned by the user", async () => {
    await removeSubscription("u1", "https://push.example/abc");
    expect(mockDb.pushSubscription.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", endpoint: "https://push.example/abc" },
    });
  });
});

describe("sendPushToUser", () => {
  const sub = {
    id: "s1",
    endpoint: "https://push.example/abc",
    p256dh: "p",
    auth: "a",
  };

  it("returns 0 without touching the push service when unconfigured", async () => {
    mockDb.pushSubscription.findMany.mockResolvedValue([sub]);
    const delivered = await sendPushToUser("u1", { title: "t", body: "b" });
    expect(delivered).toBe(0);
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it("returns 0 when the user has no subscriptions", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([]);
    const delivered = await sendPushToUser("u1", { title: "t", body: "b" });
    expect(delivered).toBe(0);
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it("delivers to every subscription and counts successes", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([
      sub,
      { ...sub, id: "s2", endpoint: "https://push.example/def" },
    ]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    const delivered = await sendPushToUser("u1", { title: "t", body: "b", url: "/x" });

    expect(delivered).toBe(2);
    expect(mockSendNotification).toHaveBeenCalledTimes(2);
    expect(mockSendNotification).toHaveBeenCalledWith(
      { endpoint: sub.endpoint, keys: { p256dh: "p", auth: "a" } },
      JSON.stringify({ title: "t", body: "b", url: "/x" }),
      { TTL: 86_400 },
    );
  });

  it("prunes endpoints the push service reports as gone (404/410)", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([sub]);
    mockSendNotification.mockRejectedValue(
      Object.assign(new Error("not found"), { statusCode: 410 }),
    );

    const delivered = await sendPushToUser("u1", { title: "t", body: "b" });

    expect(delivered).toBe(0);
    expect(mockDb.pushSubscription.deleteMany).toHaveBeenCalledWith({
      where: { id: "s1" },
    });
  });

  it("keeps the row and tolerates other failures (500)", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([sub]);
    mockSendNotification.mockRejectedValue(
      Object.assign(new Error("boom"), { statusCode: 500 }),
    );

    const delivered = await sendPushToUser("u1", { title: "t", body: "b" });

    expect(delivered).toBe(0);
    expect(mockDb.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });

  it("one dead device does not prevent delivery to the rest", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([
      sub,
      { ...sub, id: "s2", endpoint: "https://push.example/def" },
    ]);
    mockSendNotification
      .mockRejectedValueOnce(Object.assign(new Error("gone"), { statusCode: 404 }))
      .mockResolvedValueOnce({ statusCode: 201 });

    const delivered = await sendPushToUser("u1", { title: "t", body: "b" });

    expect(delivered).toBe(1);
    expect(mockDb.pushSubscription.deleteMany).toHaveBeenCalledWith({
      where: { id: "s1" },
    });
  });

  it("applies VAPID details once per credential set", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockResolvedValue([sub]);
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    await sendPushToUser("u1", { title: "t", body: "b" });
    await sendPushToUser("u1", { title: "t", body: "b" });

    expect(mockSetVapidDetails).toHaveBeenCalledTimes(1);
  });
});

describe("sendPushToUserAsync", () => {
  it("is a no-op when unconfigured", () => {
    expect(() => sendPushToUserAsync("u1", { title: "t", body: "b" })).not.toThrow();
    expect(mockDb.pushSubscription.findMany).not.toHaveBeenCalled();
  });

  it("does not throw synchronously even if the send fails", async () => {
    setVapidEnv();
    mockDb.pushSubscription.findMany.mockRejectedValue(new Error("db down"));
    expect(() => sendPushToUserAsync("u1", { title: "t", body: "b" })).not.toThrow();
    // Let the floating promise settle so vitest does not see an unhandled rejection.
    await new Promise((r) => setTimeout(r, 0));
  });
});