import type { Locale } from "@/lib/store";

export interface StepData {
  id: string;
  title: string;
  type: "video" | "text" | "coding" | "quiz" | "assignment" | "matching" | "ordering" | "essay" | "file_upload" | "drag_drop";
  content: string | null;
  videoUrl: string | null;
  duration: number;
  isFree: boolean;
  sortOrder: number;
  completed: boolean;
  module: {
    id: string;
    title: string;
    courseId: string;
    sortOrder: number;
  };
  assignments: AssignmentData[];
  progress: ProgressData | null;
  prevStepId: string | null;
  nextStepId: string | null;
  isEnrolled: boolean;
}

export interface AssignmentData {
  id: string;
  title: string;
  description: string;
  type: string;
  /**
   * Renderable data for the exercise. For matching/ordering/drag_drop the
   * server rewrites this into an answer-free projection (see
   * `lib/assignment-options.ts`) — the stored payload contains the answer key.
   */
  options: string | null;
  /** Quiz only. True when more than one option is correct. The key is not sent. */
  multiple?: boolean;
  points: number;
  maxAttempts?: number;
  timeLimit?: number | null;
  /**
   * Absolute deadline (ISO) for timed assignments, computed by the server from
   * the earliest recorded activity. The countdown starts from here so a page
   * reload does not reset it; null when the assignment has no timer or no
   * activity has been recorded yet.
   */
  deadline?: string | null;
}

export interface ProgressData {
  id: string;
  completed: boolean;
  score: number | null;
  timeSpent: number;
}

export interface StepComponentProps {
  step: StepData;
  locale: Locale;
  submittingAssignment: boolean;
  onSubmitAssignment: (assignmentId: string, answer: unknown) => Promise<unknown>;
  onStepComplete: () => void;
}

export interface CourseStructure {
  id: string;
  title: string;
  modules: ModuleStructure[];
  totalLessons: number;
  completedLessons: number;
  progress: number;
}

export interface ModuleStructure {
  id: string;
  title: string;
  sortOrder: number;
  lessons: LessonStructure[];
}

export interface LessonStructure {
  id: string;
  title: string;
  type: string;
  duration: number;
  isFree: boolean;
  sortOrder: number;
  completed: boolean;
}

export function shuffleArray<T>(arr: T[]): T[] {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
