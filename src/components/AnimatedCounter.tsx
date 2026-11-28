"use client";

import { useEffect, useRef, useState } from "react";
import { useAppStore } from "@/lib/store";
import { formatNumber } from "@/lib/utils";

interface AnimatedCounterProps {
  end: number;
  duration?: number;
  suffix?: string;
  prefix?: string;
  decimals?: number;
}

export function AnimatedCounter({
  end,
  duration = 2000,
  suffix = "",
  prefix = "",
  decimals = 0,
}: AnimatedCounterProps) {
  const [count, setCount] = useState(0);
  const [hasStarted, setHasStarted] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const rafRef = useRef<number>(0);
  const hasStartedRef = useRef(false);
  const locale = useAppStore((s) => s.locale);

  // Fallback: если IO не сработал за 2 с (rAF заблокирован / вкладка скрыта),
  // стартуем по видимости документа.
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const startOnVisible = () => {
      if (!hasStartedRef.current && document.visibilityState === "visible") {
        hasStartedRef.current = true;
        setHasStarted(true);
      }
    };

    // Fallback: старт через 2 сек, если IO не сработал
    fallbackTimerRef.current = setTimeout(startOnVisible, 2000);

    // Реагируем на появление вкладки
    document.addEventListener("visibilitychange", startOnVisible);

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !hasStartedRef.current) {
          // Отменяем fallback
          if (fallbackTimerRef.current) {
            clearTimeout(fallbackTimerRef.current);
            fallbackTimerRef.current = undefined;
          }
          hasStartedRef.current = true;
          setHasStarted(true);
        }
      },
      { threshold: 0.3 }
    );

    observer.observe(el);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", startOnVisible);
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!hasStarted) return;

    const startTime = performance.now();

    const animate = (currentTime: number) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / duration, 1);
      // Ease-out cubic
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = eased * end;

      setCount(current);

      if (progress < 1) {
        rafRef.current = requestAnimationFrame(animate);
      } else {
        setCount(end);
      }
    };

    rafRef.current = requestAnimationFrame(animate);

    // Fallback: если rAF не тикает (скрытая вкладка/приостановленный рендер),
    // гарантируем финальное значение по таймеру.
    const settle = setTimeout(() => setCount(end), duration + 500);

    return () => {
      cancelAnimationFrame(rafRef.current);
      clearTimeout(settle);
    };
  }, [hasStarted, end, duration]);

  const formatted = decimals > 0
    ? count.toFixed(decimals)
    : formatNumber(Math.round(count), locale);

  return (
    <span ref={ref}>
      {prefix}{formatted}{suffix}
    </span>
  );
}
