// @vitest-environment node
/**
 * Route-level tests for GET /api/courses/[id]/lessons/[lessonId].
 *
 * A timed assignment measures its deadline from the earliest recorded activity
 * (see assignments/[assignmentId]). Before this fix a student who had just
 * opened the lesson had no Progress row at all, so the first attempt was
 * unbounded. Opening a lesson that contains a timed assignment must record the
 * start once — and re-opening must not move it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockDb, mockHandleApiError } = vi.hoisted(() => ({
  mockDb: {
    course: { findFirst: vi.fn() },
    lesson: { findUnique: vi.fn() },
    enrollment: { findUnique: vi.fn() },
    progress: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    assignmentSubmission: { findMany: vi.fn() },
    module: { findMany: vi.fn() },
  },
  mockHandleApiError: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: mockDb,
  Prisma: {},
}));

vi.mock("@/lib/auth", () => ({
  getAuthSession: vi.fn(),
  requireAuth: vi.fn((session: { user?: unknown } | null) => Boolean(session?.user)),
  authErrorResponse: vi.fn(
    () => new Response(JSON.stringify({ error: "Необходимо авторизоваться" }), { status: 401 }),
  ),
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: () => () => null,
  RATE_LIMITS: { default: { windowMs: 60_000, maxRequests: 10 }, progress: { windowMs: 60_000, maxRequests: 10 } },
}));

vi.mock("@/lib/api-errors", () => ({
  handleApiError: (...args: unknown[]) => mockHandleApiError(...args),
}));

vi.mock("@/lib/notifications", () => ({
  createNotification: vi.fn(),
}));

vi.mock("@/lib/email-dispatch", () => ({
  dispatchEmail: vi.fn(),
}));

vi.mock("@/lib/emails", () => ({
  certificateEmail: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  env: { NEXTAUTH_URL: "http://localhost:3000" },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/lesson-score", () => ({
  computeLessonScore: vi.fn(),
}));

import { getAuthSession } from "@/lib/auth";
import { GET } from "@/app/api/courses/[id]/lessons/[lessonId]/route";

const COURSE_ID = "11111111-1111-4111-8111-111111111111";
const LESSON_ID = "22222222-2222-4222-8222-222222222222";

const session = { user: { id: "user-1", role: "student" } };

function baseLesson(overrides: Record<string, unknown> = {}) {
  return {
    id: LESSON_ID,
    title: "Урок",
    type: "text",
    content: "Текст",
    videoUrl: null,
    duration: 5,
    isFree: false,
    sortOrder: 1,
    module: { id: "mod-1", title: "Модуль", courseId: COURSE_ID, sortOrder: 1 },
    assignments: [],
    ...overrides,
  };
}

function timedEssay(id: string, timeLimit: number) {
  return {
    id,
    title: "Задание",
    description: "",
    type: "essay",
    points: 10,
    options: null,
    correctAnswer: null,
    maxAttempts: 0,
    timeLimit,
  };
}

function getRequest() {
  return new NextRequest(`http://localhost/api/courses/${COURSE_ID}/lessons/${LESSON_ID}`);
}

function getContext() {
  return { params: Promise.resolve({ id: COURSE_ID, lessonId: LESSON_ID }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthSession).mockResolvedValue(session as never);
  mockDb.course.findFirst.mockResolvedValue({ id: COURSE_ID, teacherId: null, isPublished: true });
  mockDb.lesson.findUnique.mockResolvedValue(baseLesson());
  mockDb.enrollment.findUnique.mockResolvedValue({ status: "active" });
  mockDb.progress.findUnique.mockResolvedValue(null);
  mockDb.progress.findMany.mockResolvedValue([]);
  mockDb.progress.upsert.mockResolvedValue({});
  mockDb.assignmentSubmission.findMany.mockResolvedValue([]);
  mockDb.module.findMany.mockResolvedValue([
    { id: "mod-1", lessons: [{ id: LESSON_ID }] },
  ]);
  mockHandleApiError.mockReturnValue(
    new Response(JSON.stringify({ error: "internal" }), { status: 500 }),
  );
});

describe("GET /api/courses/[id]/lessons/[lessonId] — старт таймера задания", () => {
  it("records the start when a lesson with a timed assignment is opened for the first time", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ id: "a-1", title: "Задание", description: "", type: "essay", points: 10, options: null, correctAnswer: null, maxAttempts: 0, timeLimit: 30 }] }),
    );

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);

    expect(mockDb.progress.upsert).toHaveBeenCalledTimes(1);
    const arg = mockDb.progress.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ userId_lessonId: { userId: "user-1", lessonId: LESSON_ID } });
    expect(arg.create.userId).toBe("user-1");
    expect(arg.create.lessonId).toBe(LESSON_ID);
    expect(arg.create.lastAccessed).toBeInstanceOf(Date);
    // Existing row must not be touched: re-opening the page cannot reset the clock.
    expect(arg.update).toEqual({});
  });

  it("does not create a Progress row for a lesson without a timed assignment", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ id: "a-1", title: "Тест", description: "", type: "quiz", points: 10, options: "[]", correctAnswer: "[\"0\"]", maxAttempts: 3, timeLimit: null }] }),
    );

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);
    expect(mockDb.progress.upsert).not.toHaveBeenCalled();
  });

  it("treats timeLimit 0 as unlimited and does not create a Progress row", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ id: "a-1", title: "Тест", description: "", type: "quiz", points: 10, options: "[]", correctAnswer: "[\"0\"]", maxAttempts: 3, timeLimit: 0 }] }),
    );

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);
    expect(mockDb.progress.upsert).not.toHaveBeenCalled();
  });

  it("keeps an existing Progress row untouched (the clock keeps its original start)", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ id: "a-1", title: "Задание", description: "", type: "essay", points: 10, options: null, correctAnswer: null, maxAttempts: 0, timeLimit: 30 }] }),
    );
    mockDb.progress.findUnique.mockResolvedValue({
      id: "p-1",
      completed: false,
      lastAccessed: new Date(Date.now() - 60 * 60_000),
    });

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);
    expect(mockDb.progress.upsert).not.toHaveBeenCalled();
  });

  it("does not write Progress for an anonymous visitor of a free lesson", async () => {
    vi.mocked(getAuthSession).mockResolvedValue(null as never);
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({
        isFree: true,
        assignments: [{ id: "a-1", title: "Задание", description: "", type: "essay", points: 10, options: null, correctAnswer: null, maxAttempts: 0, timeLimit: 30 }],
      }),
    );

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);
    expect(mockDb.progress.upsert).not.toHaveBeenCalled();
  });

  it("does not write Progress when access to the lesson is denied", async () => {
    mockDb.enrollment.findUnique.mockResolvedValue(null);
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ id: "a-1", title: "Задание", description: "", type: "essay", points: 10, options: null, correctAnswer: null, maxAttempts: 0, timeLimit: 30 }] }),
    );

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(403);
    expect(mockDb.progress.upsert).not.toHaveBeenCalled();
  });
});

describe("GET /api/courses/[id]/lessons/[lessonId] — дедлайн задания", () => {
  it("sends a deadline anchored on Progress.lastAccessed so a reload does not reset the countdown", async () => {
    const lastAccessed = new Date(Date.now() - 10 * 60_000);
    mockDb.lesson.findUnique.mockResolvedValue(baseLesson({ assignments: [timedEssay("a-1", 30)] }));
    mockDb.progress.findUnique.mockResolvedValue({ id: "p-1", completed: false, lastAccessed });

    const res = await GET(getRequest(), getContext());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lesson.assignments[0].deadline).toBe(
      new Date(lastAccessed.getTime() + 30 * 60_000).toISOString(),
    );
  });

  it("anchors the deadline on the earlier of the first submission and Progress.lastAccessed", async () => {
    const lastAccessed = new Date(Date.now() - 10 * 60_000);
    const firstSubmittedAt = new Date(Date.now() - 40 * 60_000);
    mockDb.lesson.findUnique.mockResolvedValue(baseLesson({ assignments: [timedEssay("a-1", 30)] }));
    mockDb.progress.findUnique.mockResolvedValue({ id: "p-1", completed: false, lastAccessed });
    mockDb.assignmentSubmission.findMany.mockResolvedValue([
      { assignmentId: "a-1", submittedAt: firstSubmittedAt },
    ]);

    const res = await GET(getRequest(), getContext());
    const body = await res.json();
    expect(body.lesson.assignments[0].deadline).toBe(
      new Date(firstSubmittedAt.getTime() + 30 * 60_000).toISOString(),
    );
  });

  it("sets the deadline from the newly recorded start on the first open", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(baseLesson({ assignments: [timedEssay("a-1", 30)] }));
    const before = Date.now();
    const res = await GET(getRequest(), getContext());
    const body = await res.json();
    const deadline = Date.parse(body.lesson.assignments[0].deadline);
    expect(deadline).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
  });

  it("sends no deadline for assignments without a time limit", async () => {
    mockDb.lesson.findUnique.mockResolvedValue(
      baseLesson({ assignments: [{ ...timedEssay("a-1", 30), timeLimit: null }] }),
    );
    mockDb.progress.findUnique.mockResolvedValue({
      id: "p-1",
      completed: false,
      lastAccessed: new Date(),
    });

    const res = await GET(getRequest(), getContext());
    const body = await res.json();
    expect(body.lesson.assignments[0].deadline).toBeNull();
    expect(mockDb.assignmentSubmission.findMany).not.toHaveBeenCalled();
  });
});
