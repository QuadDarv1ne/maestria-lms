"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { PenTool, Send, Timer } from "lucide-react";
import { toast } from "sonner";
import { t } from "@/lib/i18n";
import { LessonContent } from "./LessonContent";
import type { StepComponentProps } from "./StepTypes";

function formatTime(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function StepAssignment({ step, locale, submittingAssignment, onSubmitAssignment }: StepComponentProps) {
  const [answer, setAnswer] = useState("");
  const [submitted, setSubmitted] = useState(false);

  const assignment = step.assignments?.[0];
  const timeLimit = assignment?.timeLimit && assignment.timeLimit > 0
    ? assignment.timeLimit
    : null;
  const rawDeadlineMs = assignment?.deadline ? Date.parse(assignment.deadline) : null;
  const deadlineMs =
    rawDeadlineMs !== null && !Number.isNaN(rawDeadlineMs) ? rawDeadlineMs : null;
  const hasDeadline = deadlineMs !== null;

  // The server anchors the clock on the earliest activity (first submission or
  // the lesson's Progress.lastAccessed) and sends the resulting deadline, so
  // the countdown survives a reload. Without a deadline (no activity recorded
  // yet) fall back to the full limit, as before.
  const [timeLeft, setTimeLeft] = useState<number | null>(() => {
    if (!timeLimit || step.completed) return null;
    if (deadlineMs !== null) return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
    return timeLimit * 60;
  });
  // A page opened after the deadline is already expired: show it as such, but
  // do not auto-submit an empty answer.
  const initiallyExpired = timeLeft === 0 && timeLimit !== null && !step.completed;
  const [timedOut, setTimedOut] = useState(initiallyExpired);
  const expiredRef = useRef(initiallyExpired);

  const answerRef = useRef(answer);
  const submittedRef = useRef(submitted);

  useEffect(() => {
    answerRef.current = answer;
  }, [answer]);

  useEffect(() => {
    submittedRef.current = submitted;
  }, [submitted]);

  const submitAnswer = useCallback(async (value: string) => {
    if (!value.trim()) {
      toast.error(t("course.step.writeAnswerFirst", locale));
      return;
    }
    if (!assignment) return;
    const result = await onSubmitAssignment(assignment.id, value);
    if (result) {
      setSubmitted(true);
      toast.success(t("course.step.answerSent", locale));
    }
  }, [assignment, onSubmitAssignment, locale]);

  const handleSubmit = useCallback(() => {
    submitAnswer(answerRef.current);
  }, [submitAnswer]);

  useEffect(() => {
    if (!timeLimit || step.completed) return;

    const timer = setInterval(() => {
      setTimeLeft((prev) => {
        if (prev === null) return null;
        if (deadlineMs !== null) {
          return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
        }
        return prev > 0 ? prev - 1 : 0;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [timeLimit, step.completed, hasDeadline, deadlineMs]);

  // Auto-submit once when the countdown reaches zero, but never for a page
  // opened after the deadline has already passed — there is nothing to send.
  useEffect(() => {
    if (!timeLimit || step.completed || timeLeft !== 0 || expiredRef.current) return;
    expiredRef.current = true;
    setTimedOut(true);
    if (!submittedRef.current) {
      submitAnswer(answerRef.current);
    }
  }, [timeLeft, timeLimit, step.completed, submitAnswer]);

  return (
    <div className="space-y-4 mb-6">
      <Card className="border-0 shadow-sm">
        <CardContent className="p-6">
          <div className="flex items-center gap-2 mb-3 text-sm text-indigo-600">
            <PenTool className="w-4 h-4" />
            <span className="font-medium">{t("course.step.practicalAssignment", locale)}</span>
          </div>
          <LessonContent content={step.content} locale={locale} />
        </CardContent>
      </Card>

      <Card className="border-0 shadow-sm">
        <CardContent className="p-6">
          <div className="flex items-center justify-between mb-3">
            <h4 className="font-semibold">{t("course.step.yourAnswer", locale)}</h4>
            {timeLimit && (
              <Badge variant={timedOut ? "destructive" : "outline"}>
                <Timer className="w-3 h-3 mr-1" />
                {timedOut
                  ? t("course.step.timeUp", locale)
                  : t("course.step.timeRemaining", locale).replace("{time}", formatTime(timeLeft ?? 0))}
              </Badge>
            )}
          </div>
          <Textarea
            placeholder={t("course.step.answerPlaceholder", locale)}
            className="min-h-[120px] resize-y"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            disabled={submitted || timedOut}
          />
          <div className="flex items-center gap-2 mt-3">
            <Button
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
              onClick={handleSubmit}
              disabled={submitted || timedOut || submittingAssignment}
            >
              <Send className="w-4 h-4 mr-2" />
              {submitted ? t("course.step.sent", locale) : t("course.step.submitAnswer", locale)}
            </Button>
            {submitted && !timedOut && (
              <Badge className="bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400 border-0">
                {t("course.step.awaitingReview", locale)}
              </Badge>
            )}
            {timedOut && (
              <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 border-0">
                {t("course.step.timeUpNotice", locale)}
              </Badge>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}