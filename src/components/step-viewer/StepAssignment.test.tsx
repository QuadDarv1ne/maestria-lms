/**
 * The countdown used to start from the full `timeLimit` on every mount, so a
 * page reload restored all 30 minutes while the server (which anchors on the
 * earliest activity) would refuse the answer. The server now sends an absolute
 * `deadline`, and the component must count down from it — including refusing a
 * page opened after the deadline, without auto-submitting an empty answer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { StepAssignment } from "./StepAssignment";
import type { StepData } from "./StepTypes";

const ASSIGNMENT_ID = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

function baseStep(assignment: Record<string, unknown>): StepData {
  return {
    id: "lesson-1",
    title: "Урок",
    type: "assignment",
    content: null,
    videoUrl: null,
    duration: 5,
    isFree: false,
    sortOrder: 1,
    completed: false,
    module: { id: "mod-1", title: "Модуль", courseId: "course-1", sortOrder: 1 },
    assignments: [
      {
        id: ASSIGNMENT_ID,
        title: "Задание",
        description: "",
        type: "essay",
        options: null,
        points: 10,
        maxAttempts: 0,
        timeLimit: 30,
        ...assignment,
      },
    ],
    progress: null,
    prevStepId: null,
    nextStepId: null,
    isEnrolled: true,
  };
}

function renderAssignment(
  assignment: Record<string, unknown>,
  onSubmitAssignment = vi.fn(),
) {
  return render(
    <StepAssignment
      step={baseStep(assignment)}
      locale="ru"
      submittingAssignment={false}
      onSubmitAssignment={onSubmitAssignment}
      onStepComplete={vi.fn()}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("StepAssignment — таймер по серверному дедлайну", () => {
  it("counts down from the server deadline instead of the full limit", () => {
    const deadline = new Date(Date.now() + 10 * 60_000).toISOString();
    renderAssignment({ deadline });

    expect(screen.getByText(/10:00/)).toBeTruthy();
    expect(screen.queryByText(/30:00/)).toBeNull();
  });

  it("falls back to the full limit when no deadline is recorded", () => {
    renderAssignment({ deadline: null });

    expect(screen.getByText(/30:00/)).toBeTruthy();
  });

  it("blocks the answer when the deadline has already passed and does not auto-submit", () => {
    const deadline = new Date(Date.now() - 60_000).toISOString();
    const onSubmitAssignment = vi.fn();
    renderAssignment({ deadline }, onSubmitAssignment);

    expect(screen.getAllByText(/Время вышло/i)).toBeTruthy();
    const textarea = screen.getByPlaceholderText(/Ответ/i) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(onSubmitAssignment).not.toHaveBeenCalled();
  });

  it("auto-submits the answer once when the deadline is reached while typing", () => {
    vi.useFakeTimers();
    const deadline = new Date(Date.now() + 1_000).toISOString();
    const onSubmitAssignment = vi.fn().mockResolvedValue({ id: "sub-1" });
    renderAssignment({ deadline }, onSubmitAssignment);

    fireEvent.change(screen.getByPlaceholderText(/Ответ/i), {
      target: { value: "черновик ответа" },
    });

    act(() => {
      vi.advanceTimersByTime(1_500);
    });

    expect(onSubmitAssignment).toHaveBeenCalledTimes(1);
    expect(onSubmitAssignment).toHaveBeenCalledWith(ASSIGNMENT_ID, "черновик ответа");
  });
});