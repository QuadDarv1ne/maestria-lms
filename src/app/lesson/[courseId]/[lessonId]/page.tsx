import { redirect } from "next/navigation";
import { use } from "react";

/**
 * Legacy lesson URL (`/lesson/<courseId>/<lessonId>`) from before the course
 * layout was introduced. The rich viewer with the course sidebar, progress
 * bar and auto-advance lives at `/course/<courseId>/lesson/<lessonId>`, so
 * old links, bookmarks and notification payloads are forwarded there with a
 * permanent redirect instead of rendering a stripped-down duplicate page.
 */
export default function Page({
  params,
}: {
  params: Promise<{ courseId: string; lessonId: string }>;
}) {
  const { courseId, lessonId } = use(params);
  redirect(`/course/${courseId}/lesson/${lessonId}`);
}