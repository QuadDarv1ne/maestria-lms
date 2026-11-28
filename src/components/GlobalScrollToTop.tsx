"use client";

import { useEffect, useState, useCallback } from "react";
import { useAppStore } from "@/lib/store";
import { t } from "@/lib/i18n";
import { ArrowUp } from "lucide-react";
import { useScrollProgress } from "@/hooks/useScrollProgress";
import { cn } from "@/lib/utils";

export function GlobalScrollToTop() {
  // Стартуем с false на сервере и при первой гидрации клиента, чтобы
  // className совпадал. Реальное значение позиции скролла выставляем в
  // useEffect после монтирования — это устраняет hydration mismatch,
  // когда браузер восстановил позицию скролла до 300px.
  const [visible, setVisible] = useState(false);
  const [hovered, setHovered] = useState(false);
  const progress = useScrollProgress();
  const locale = useAppStore((s) => s.locale);
  const theme = useAppStore((s) => s.theme);

  useEffect(() => {
    const handleScroll = () => setVisible(window.scrollY > 300);
    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const scrollToTop = useCallback(() => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  // SVG-кольцо: 48px viewBox, circle r=20
  const radius = 20;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (progress / 100) * circumference;

  // Цвета кольца под тему
  const ringColor =
    theme === "dark"
      ? "rgba(124, 106, 255, 0.9)"
      : theme === "amber"
        ? "rgba(180, 83, 9, 0.9)"
        : "rgba(41, 98, 255, 0.9)";
  const trackColor =
    theme === "dark"
      ? "rgba(124, 106, 255, 0.15)"
      : theme === "amber"
        ? "rgba(180, 83, 9, 0.15)"
        : "rgba(41, 98, 255, 0.15)";

  // Процент для тултипа
  const progressPercent = Math.round(progress);

  return (
    <button
      onClick={scrollToTop}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-label={t("doc.scrollToTop", locale)}
      title={`${progressPercent}%`}
      className={cn(
        "fixed bottom-6 right-6 z-50",
        "flex items-center justify-center",
        "w-12 h-12 rounded-full",
        "bg-background/80 backdrop-blur-md",
        "text-foreground shadow-lg",
        "border border-border/50",
        "transition-all duration-300 ease-out",
        "hover:scale-110 hover:shadow-xl hover:border-primary/40",
        "active:scale-95",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        visible ? "translate-y-0 opacity-100 pointer-events-auto" : "translate-y-4 opacity-0 pointer-events-none"
      )}
      data-cursor="pointer"
    >
      <svg
        className="absolute inset-0 w-full h-full -rotate-90"
        viewBox="0 0 48 48"
        aria-hidden="true"
      >
        <circle
          cx="24"
          cy="24"
          r={radius}
          fill="none"
          stroke={trackColor}
          strokeWidth="3"
        />
        <circle
          cx="24"
          cy="24"
          r={radius}
          fill="none"
          stroke={ringColor}
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
          className="transition-[stroke-dashoffset] duration-150 ease-out"
        />
      </svg>
      <ArrowUp
        className={cn(
          "w-4 h-4 relative z-10 transition-all duration-300",
          hovered ? "-translate-y-0.5 scale-110" : ""
        )}
      />
    </button>
  );
}
