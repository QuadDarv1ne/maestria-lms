import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockDb, mockCreateNotification } = vi.hoisted(() => ({
  mockDb: {
    lessonComment: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    course: {
      findUnique: vi.fn(),
    },
  },
  mockCreateNotification: vi.fn(),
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
  RATE_LIMITS: { default: { windowMs: 60_000, maxRequests: 10 }, commentCreate: { windowMs: 60_000, maxRequests: 10 } },
}));

vi.mock("@/lib/notifications", () => ({
  createNotification: (...args: unknown[]) => mockCreateNotification(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/lesson-access", () => ({
  resolveLessonAccess: vi.fn(),
}));

import { getAuthSession } from "@/lib/auth";
import { resolveLessonAccess } from "@/lib/lesson-access";
import { POST } from "@/app/api/courses/[id]/lessons/[lessonId]/comments/route";

const COURSE_ID = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
const LESSON_ID = "cccccccc-cccc-4ccc-a8cc-cccccccccccc";
const STUDENT_ID = "dddddddd-dddd-4ddd-b8dd-dddddddddddd";
const TEACHER_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PARENT_COMMENT_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

const accessData = {
  lessonId: LESSON_ID,
  courseId: COURSE_ID,
  isEnrolled: true,
  isFree: true,
  courseTeacherId: TEACHER_ID,
  courseTitle: "Тестовый курс",
  isPublished: true,
};

const comment = {
  id: PARENT_COMMENT_ID,
  content: "Комментарий",
  isEdited: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  parentId: null,
  user: { id: STUDENT_ID, name: "Студент", image: null, role: "STUDENT" },
};

function commentRequest(body: unknown) {
  return new NextRequest(
    `http://localhost/api/courses/${COURSE_ID}/lessons/${LESSON_ID}/comments`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

function routeContext() {
  return { params: Promise.resolve({ id: COURSE_ID, lessonId: LESSON_ID }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthSession).mockResolvedValue({
    user: { id: STUDENT_ID, name: "Студент" },
  } as never);
  vi.mocked(resolveLessonAccess).mockResolvedValue({ data: accessData } as never);
  mockDb.lessonComment.create.mockResolvedValue(comment);
  mockDb.course.findUnique.mockResolvedValue({ title: "Тестовый курс", teacherId: TEACHER_ID });
  mockCreateNotification.mockResolvedValue({ id: "notif-1" });
});

describe("POST /api/courses/[id]/lessons/[lessonId]/comments — notifications", () => {
  it("notifies the teacher about a new root comment", async () => {
    const res = await POST(commentRequest({ content: "Вопрос по уроку" }), routeContext());
    expect(res.status).toBe(201);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: TEACHER_ID, type: "comment" }),
    );
  });

  it("notifies the parent author about a reply and not the teacher", async () => {
    mockDb.lessonComment.findUnique.mockResolvedValue({
      lessonId: LESSON_ID,
      userId: TEACHER_ID,
      parentId: null,
    });

    const res = await POST(
      commentRequest({ content: "Спасибо!", parentId: PARENT_COMMENT_ID }),
      routeContext(),
    );
    expect(res.status).toBe(201);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: TEACHER_ID,
        type: "comment",
        title: "Ответ на комментарий",
      }),
    );
  });

  it("does not notify yourself when replying to your own comment", async () => {
    mockDb.lessonComment.findUnique.mockResolvedValue({
      lessonId: LESSON_ID,
      userId: STUDENT_ID,
      parentId: null,
    });

    const res = await POST(
      commentRequest({ content: "Уточнение", parentId: PARENT_COMMENT_ID }),
      routeContext(),
    );
    expect(res.status).toBe(201);
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it("does not notify when the teacher replies to a student comment (student gets notified)", async () => {
    vi.mocked(getAuthSession).mockResolvedValue({
      user: { id: TEACHER_ID, name: "Учитель" },
    } as never);
    mockDb.lessonComment.findUnique.mockResolvedValue({
      lessonId: LESSON_ID,
      userId: STUDENT_ID,
      parentId: null,
    });
    mockDb.lessonComment.create.mockResolvedValue({
      ...comment,
      user: { id: TEACHER_ID, name: "Учитель", image: null, role: "TEACHER" },
    });

    const res = await POST(
      commentRequest({ content: "Ответ преподавателя", parentId: PARENT_COMMENT_ID }),
      routeContext(),
    );
    expect(res.status).toBe(201);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: STUDENT_ID, type: "comment" }),
    );
  });

  it("rejects a reply to a nested comment", async () => {
    mockDb.lessonComment.findUnique.mockResolvedValue({
      lessonId: LESSON_ID,
      userId: STUDENT_ID,
      parentId: "11111111-1111-4111-8111-111111111111",
    });

    const res = await POST(
      commentRequest({ content: "Ответ", parentId: PARENT_COMMENT_ID }),
      routeContext(),
    );
    expect(res.status).toBe(400);
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});
