import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDb, mockCreateNotification } = vi.hoisted(() => ({
  mockDb: {
    user: { findUnique: vi.fn(), count: vi.fn() },
    enrollment: { findMany: vi.fn() },
    progress: { count: vi.fn() },
    achievementAward: { findMany: vi.fn(), create: vi.fn() },
  },
  mockCreateNotification: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: mockDb,
  Prisma: {},
}));

vi.mock("@/lib/notifications", () => ({
  createNotification: (...args: unknown[]) => mockCreateNotification(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { checkAchievements } from "@/lib/achievement-awards";

// user + derived stats used by buildCheckData
function mockUserData(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    role: "student",
    createdAt: new Date("2026-01-01"),
    _count: { reviews: 0 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default stats: empty user, 2 total users (networker earned)
  mockDb.user.findUnique.mockResolvedValue(mockUserData());
  mockDb.user.count.mockResolvedValue(2);
  mockDb.enrollment.findMany.mockResolvedValue([]);
  mockDb.progress.count.mockResolvedValue(0);
  mockDb.achievementAward.findMany.mockResolvedValue([]);
  mockDb.achievementAward.create.mockResolvedValue({ id: "award-1" });
  mockCreateNotification.mockResolvedValue({ id: "notif-1" });
});

describe("checkAchievements", () => {
  it("awards networker for a non-lonely platform and notifies", async () => {
    const { awarded } = await checkAchievements("user-1");
    const ids = awarded.map((a) => a.id);
    expect(ids).toContain("networker");
    expect(ids).not.toContain("teacher"); // role student — teacher achievement locked
    // first-step requires enrollment — none here
    expect(ids).not.toContain("first-step");
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        type: "achievement",
        title: "Новое достижение!",
      }),
    );
  });

  it("awards first-step after an enrollment and persists the award row", async () => {
    mockDb.enrollment.findMany.mockResolvedValue([
      { status: "active", progress: 0, course: { categoryId: "cat-1" } },
    ]);

    const { awarded } = await checkAchievements("user-1");
    expect(awarded.map((a) => a.id)).toContain("first-step");
    expect(mockDb.achievementAward.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: "user-1", achievementId: "first-step" }),
    });
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        type: "achievement",
        message: expect.stringContaining("Первый шаг"),
        link: "/achievements",
      }),
    );
  });

  it("is idempotent: already awarded achievements are skipped", async () => {
    mockDb.achievementAward.findMany.mockResolvedValue([
      { achievementId: "networker" },
      { achievementId: "early-bird" },
      { achievementId: "first-step" },
    ]);
    mockDb.enrollment.findMany.mockResolvedValue([
      { status: "active", progress: 0, course: { categoryId: "cat-1" } },
    ]);

    const { awarded } = await checkAchievements("user-1");
    expect(awarded.map((a) => a.id)).not.toContain("networker");
    expect(awarded.map((a) => a.id)).not.toContain("first-step");
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it("does not award course-completion achievements for zero progress", async () => {
    const { awarded } = await checkAchievements("user-1");
    const ids = awarded.map((a) => a.id);
    expect(ids).not.toContain("finish-line");
    expect(ids).not.toContain("start");
    expect(ids).not.toContain("mentor");
  });

  it("awards course-completion achievements for a finished course", async () => {
    mockDb.enrollment.findMany.mockResolvedValue([
      { status: "completed", progress: 100, course: { categoryId: "cat-1" } },
    ]);
    mockDb.progress.count.mockImplementation(
      (args: { where?: { lesson?: { type?: { in?: string[] } } } }) => {
        const coding = args?.where?.lesson?.type?.in?.includes("coding");
        return Promise.resolve(coding ? 1 : 3);
      },
    );

    const { awarded } = await checkAchievements("user-1");
    const ids = awarded.map((a) => a.id);
    expect(ids).toContain("finish-line");
    expect(ids).toContain("start");
    expect(ids).toContain("halfway");
  });

  it("returns empty and does not throw when the user is missing", async () => {
    mockDb.user.findUnique.mockResolvedValue(null);
    const { awarded } = await checkAchievements("ghost");
    expect(awarded).toEqual([]);
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it("survives a unique-constraint race on award create", async () => {
    mockDb.achievementAward.create.mockRejectedValue(new Error("P2002"));
    const { awarded } = await checkAchievements("user-1");
    // No award persisted → no notification, no throw
    expect(awarded).toEqual([]);
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});
