"use client";
import { useRouter } from "next/navigation";
import Link from "next/link";

import React, { useState, useMemo } from "react";
import { useAppStore, type Locale } from "@/lib/store";
import { t } from "@/lib/i18n";
import { apiErrorMessage } from "@/lib/api-error-codes";
import { sanitizeContent } from "@/lib/sanitize";
import { log } from "@/lib/logger";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Star,
  Clock,
  BookOpen,
  Users,
  Award,
  Play,
  Lock,
  CheckCircle2,
  ArrowLeft,
  Loader2,
  Heart,
  Share2,
  FileCheck,
  ChevronDown,
} from "lucide-react";
import { toast } from "sonner";

import { ReviewForm } from "@/components/ReviewForm";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationPrevious,
  PaginationNext,
  PaginationLink,
  PaginationEllipsis,
} from "@/components/ui/pagination";
import { CourseImage } from "@/components/CourseImage";
import { LessonContent } from "@/components/step-viewer/LessonContent";
import { formatDate, formatCurrency, getInitials } from "@/lib/utils";
import { levelLabels, levelColors, lessonTypeIcon } from "@/lib/constants";
import { useCourse, useCourseReviews } from "@/hooks/useCourses";
import {
  PaymentMethodSelector,
  useAvailablePaymentMethods,
} from "@/components/payments/PaymentMethodSelector";
import { useQueryClient } from "@tanstack/react-query";
import { CourseDetailSkeleton } from "@/components/skeletons/CourseDetailSkeleton";
interface LessonItem {
  id: string;
  title: string;
  type: string;
  duration: number;
  isFree: boolean;
  completed?: boolean;
  content?: string | null;
  videoUrl?: string | null;
}

interface ModuleItem {
  id: string;
  title: string;
  description?: string | null;
  sortOrder: number;
  lessons?: LessonItem[];
}

interface ReviewItem {
  id: string;
  rating: number;
  comment?: string | null;
  createdAt: string;
  user?: { name: string | null; image: string | null };
}

interface CourseDetail {
  id: string;
  title: string;
  slug: string;
  description: string;
  shortDesc: string | null;
  image: string | null;
  price: number;
  oldPrice: number | null;
  currency: string;
  level: string;
  duration: string | null;
  isFeatured: boolean;
  hasCertificate: boolean;
  rating: number;
  reviewCount: number;
  studentCount: number;
  tags: string | null;
  requirements: string | null;
  whatYouLearn: string | null;
  teacher: {
    id: string;
    name: string | null;
    image: string | null;
    bio: string | null;
  };
  category: {
    id: string;
    name: string;
    slug: string;
    icon: string | null;
    color: string | null;
  };
  modules?: ModuleItem[];
  reviews: ReviewItem[];
  totalLessons: number;
  totalDuration: number;
  freeLessons: number;
  isEnrolled: boolean;
  enrollmentStatus: string | null;
  enrollmentProgress: number;
}

export function CourseDetailPage({ courseId }: { courseId: string }) {
  const router = useRouter();
  const user = useAppStore((s) => s.user);
  const toggleFavorite = useAppStore((s) => s.toggleFavorite);
  const isFavorite = useAppStore((s) => s.isFavorite);
  const publishNotification = useAppStore((s) => s.publishNotification);
  const locale = useAppStore((s) => s.locale);
  const queryClient = useQueryClient();
  const [enrolling, setEnrolling] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<string>("");
  const { options: paymentOptions, loading: paymentOptionsLoading } = useAvailablePaymentMethods();
  // Первый доступный способ оплаты выбирается вычислением, а не эффектом.
  const selectedPayment = paymentMethod || (paymentOptions[0]
    ? `${paymentOptions[0].provider}:${paymentOptions[0].method}`
    : "");
  const [promoCode, setPromoCode] = useState("");
  const [promoCodeValid, setPromoCodeValid] = useState<boolean | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoDiscount, setPromoDiscount] = useState(0);
  const [promoFinalPrice, setPromoFinalPrice] = useState<number | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [reviewPage, setReviewPage] = useState(1);

  const { data: courseData, isLoading } = useCourse(courseId);
  const { data: reviewsData } = useCourseReviews(courseId, reviewPage);

  const course = courseData?.course as CourseDetail | null | undefined;
  const reviews = (reviewsData?.reviews as ReviewItem[] | undefined) ?? [];
  const loading = isLoading;

  // Generate JSON-LD Course schema for SEO — before all early returns
  const courseSchema = useMemo(() => {
    if (!course) return null;
    const baseOrigin = typeof window !== "undefined" ? window.location.origin : "";
    return {
      "@context": "https://schema.org",
      "@type": "Course",
      name: course.title,
      description: course.shortDesc || course.description || "",
      image: course.image || undefined,
      url: `${baseOrigin}/course/${course.slug}`,
      provider: {
        "@type": "Organization",
        name: "Maestria",
        sameAs: baseOrigin,
      },
      teacher: course.teacher?.name
        ? { "@type": "Person", name: course.teacher.name }
        : undefined,
      courseMode: course.level || "online",
      offers: {
        "@type": "Offer",
        price: course.price > 0 ? String(course.price) : "0",
        priceCurrency: course.currency || "RUB",
        availability: "https://schema.org/InStock",
        validFrom: new Date().toISOString(),
      },
      aggregateRating: course.reviewCount > 0
        ? {
            "@type": "AggregateRating",
            ratingValue: String(course.rating),
            reviewCount: String(course.reviewCount),
            bestRating: "5",
            worstRating: "1",
          }
        : undefined,
    };
  }, [course]);

  const favored = isFavorite(courseId);

  const invalidateCourse = () => {
    queryClient.invalidateQueries({ queryKey: ["course", courseId] });
    queryClient.invalidateQueries({ queryKey: ["course-reviews", courseId] });
  };

  const showEnrollmentNotification = () => {
    if (!user) return;
    publishNotification({
      type: "enrollment",
      title: t("notifications.type.enrollment", locale),
      message: t("course.enrollFree", locale),
      read: false,
      link: `/course/${courseId}`,
    }, user.id);
  };

  const validatePromo = async () => {
    if (!user) {
      router.push("?dialog=login");
      return;
    }
    if (!promoCode.trim()) return;
    setPromoLoading(true);
    setPromoError(null);
    try {
      const res = await fetch("/api/payments/promo/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: promoCode, courseId }),
      });
      const data = await res.json();
      if (data.valid) {
        setPromoCodeValid(true);
        setPromoDiscount(data.discountAmount ?? 0);
        setPromoFinalPrice(data.finalPrice ?? null);
      } else {
        setPromoCodeValid(false);
        setPromoDiscount(0);
        setPromoFinalPrice(null);
        setPromoError(apiErrorMessage(data, locale, "course.promoInvalid"));
      }
    } catch (err) {
      log.error("Promo validation failed", { error: err instanceof Error ? err.message : String(err) });
      setPromoCodeValid(false);
      setPromoDiscount(0);
      setPromoFinalPrice(null);
      setPromoError(t("course.promoInvalid", locale));
    } finally {
      setPromoLoading(false);
    }
  };

  const clearPromo = () => {
    setPromoCode("");
    setPromoCodeValid(null);
    setPromoDiscount(0);
    setPromoFinalPrice(null);
    setPromoError(null);
  };

  const handleEnroll = async () => {
    if (!user) {
      router.push("?dialog=login");
      return;
    }
    setEnrolling(true);
    try {
      const [provider, method] = selectedPayment.split(":");
      const res = await fetch(`/api/courses/${courseId}/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: provider || undefined,
          method: method || undefined,
          promoCode: promoCodeValid ? promoCode : undefined,
        }),
      });
      const data = await res.json();

      if (res.ok) {
        if (data.requiresPayment && data.paymentId) {
          router.push(`/payment/${data.paymentId}`);
        } else {
          toast.success(data.message);
          showEnrollmentNotification();
          invalidateCourse();
        }
      } else {
        toast.error(apiErrorMessage(data, locale, "common.error"));
      }
    } catch (err) {
      log.error("Enroll failed", { error: err instanceof Error ? err.message : String(err) });
      toast.error(t("common.error", locale));
    } finally {
      setEnrolling(false);
    }
  };

  const handleToggleFavorite = () => {
    if (!user) {
      router.push("?dialog=login");
      return;
    }
    const currentlyFavored = isFavorite(courseId);
    toggleFavorite(courseId);
    toast.success(currentlyFavored ? t("profile.removeFromFavorites", locale) : t("profile.addToFavorites", locale));
  };

  const handleShare = async () => {
    const url = `${window.location.origin}/course/${courseId}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: course?.title ?? "Maestria Course", url });
      } catch (err) {
        log.warn("Share cancelled", { error: err instanceof Error ? err.message : String(err) });
      }
    } else {
      try {
        await navigator.clipboard.writeText(url);
      } catch (err) {
        log.error("Copy link failed", { error: err instanceof Error ? err.message : String(err) });
        toast.error(t("common.error", locale));
        return;
      }
      toast.success(t("common.success", locale));
    }
  };

  // Rating breakdown — real per-star counts from the reviews API.
  // Computed before early returns: React hooks must run unconditionally.
  const ratingBreakdown = useMemo(() => {
    const distribution = reviewsData?.distribution;
    const totalReviews = reviewsData?.pagination?.total ?? course?.reviewCount ?? 0;
    return [5, 4, 3, 2, 1].map(star => {
      const count = distribution ? (distribution[star] ?? 0) : 0;
      const pct = totalReviews > 0 ? Math.round((count / totalReviews) * 100) : 0;
      return { star, count, pct };
    });
  }, [reviewsData, course]);

  const continueHref = useMemo(() => {
    if (!course?.modules?.length) return "";
    let targetLessonId = "";
    for (const mod of course.modules) {
      for (const lesson of mod.lessons ?? []) {
        if (!lesson.completed) {
          targetLessonId = lesson.id;
          break;
        }
      }
      if (targetLessonId) break;
    }
    if (!targetLessonId) targetLessonId = course.modules[0]?.lessons?.[0]?.id ?? "";
    return targetLessonId ? `/course/${courseId}/lesson/${targetLessonId}` : "";
  }, [course, courseId]);

  if (loading) {
    return <CourseDetailSkeleton />;
  }

  if (!course) {
    return (
      <div className="container mx-auto px-4 py-16 text-center">
        <h2 className="text-xl font-semibold mb-2">{t("course.notFound", locale)}</h2>
        <Button variant="outline" onClick={() => router.push("/catalog")}>
          {t("course.backToCatalog", locale)}
        </Button>
      </div>
    );
  }

  // Безопасный парсинг JSON с fallback
  function safeJsonParse<T>(str: string | null, fallback: T): T {
    if (!str) return fallback;
    try {
      return JSON.parse(str) as T;
    } catch (err) {
      log.warn("safeJsonParse failed", { error: err instanceof Error ? err.message : String(err) });
      return fallback;
    }
  }

  // Memoized computations — must be called before any early return
  const requirements = safeJsonParse<string[]>(course.requirements, []);
  const whatYouLearn = safeJsonParse<string[]>(course.whatYouLearn, []);

  return (
    <>
      {/* JSON-LD Course Schema for SEO */}
      {courseSchema && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(courseSchema).replace(/</g, "\\u003c") }}
        />
      )}
      <div>
      {/* Заголовок курса */}
      <section className="border-b bg-slate-950 text-white">
        <div className="container mx-auto px-4 py-8 md:py-12">
          <div className="flex items-center gap-2 mb-4">
            <Button
              variant="ghost"
              className="text-white hover:bg-white/10 -ml-4"
              onClick={() => router.push("/catalog")}
            >
              <ArrowLeft className="w-4 h-4 mr-2" />
              {t("nav.catalog", locale)}
            </Button>
            <div className="ml-auto flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                aria-label={favored ? t("profile.removeFromFavorites", locale) : t("profile.addToFavorites", locale)}
                type="button"
                className="text-white hover:bg-white/10"
                onClick={handleToggleFavorite}
              >
                <Heart className={`w-5 h-5 ${favored ? "fill-red-400 text-red-400" : ""}`} />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("profile.share", locale)}
                type="button"
                className="text-white hover:bg-white/10"
                onClick={handleShare}
              >
                <Share2 className="w-5 h-5" />
              </Button>
            </div>
          </div>
          <div className={course.image ? "grid items-center gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,26rem)] lg:gap-10" : ""}>
          <div className="max-w-3xl">
              <div className="flex items-center gap-2 mb-3">
                <Badge className="bg-white/20 text-white border-0">
                  {course.category?.name}
                </Badge>
                <Badge className={levelColors[course.level] || "bg-gray-100 text-gray-800"}>
                  {t(levelLabels[course.level] || `levels.${course.level}`, locale)}
                </Badge>
              </div>
              <h1 className="text-2xl md:text-4xl font-bold mb-3">
                {course.title}
              </h1>
              {course.shortDesc && (
                <p className="text-blue-100 text-lg mb-4">
                  {course.shortDesc}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-4 text-sm text-blue-100">
                {course.rating > 0 || course.reviewCount > 0 ? (
                  <span className="flex items-center gap-1">
                    <Star className="w-4 h-4 fill-amber-400 text-amber-400" />
                    {course.rating}
                    {course.reviewCount > 0 && (
                      <> ({course.reviewCount} {t("course.reviewsCount", locale)})</>
                    )}
                  </span>
                ) : (
                  <span>{t("catalog.noRating", locale)}</span>
                )}
                <span className="flex items-center gap-1">
                  <Users className="w-4 h-4" />
                  {course.studentCount} {t("course.students", locale)}
                </span>
                <span className="flex items-center gap-1">
                  <Clock className="w-4 h-4" />
                  {course.duration || `${course.totalDuration} ${t("course.min", locale)}`}
                </span>
                <span className="flex items-center gap-1">
                  <BookOpen className="w-4 h-4" />
                  {course.totalLessons} {t("course.lessons", locale)}
                </span>
                {course.hasCertificate && (
                  <span className="flex items-center gap-1">
                    <Award className="w-4 h-4" />
                    {t("common.certificate", locale)}
                  </span>
                )}
              </div>
          </div>
          {course.image && (
            <figure className="relative order-first aspect-video overflow-hidden rounded-2xl bg-slate-800 shadow-2xl ring-1 ring-white/20 lg:order-none">
              <CourseImage
                src={course.image}
                alt={course.title}
                priority
                sizes="(max-width: 1024px) 100vw, 420px"
                className="object-cover"
              />
            </figure>
          )}
          </div>
        </div>
      </section>

      {/* Содержание курса */}
      <div className="container mx-auto px-4 py-8">
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-3">
          <aside className="order-first lg:col-start-3 lg:row-start-1">
            <div className="lg:sticky lg:top-20">
              {/* Карточка записи */}
              <div className="lg:col-span-1">
                <Card className="border-0 shadow-xl">
                  <CardContent className="p-6">
                    {course.isEnrolled ? (
                      <div>
                        <div className="mb-4">
                          <p className="text-sm text-muted-foreground mb-1">
                            {t("course.progress", locale)}
                          </p>
                          <Progress
                            value={course.enrollmentProgress}
                            className="h-3"
                          />
                          <p className="text-sm font-semibold mt-1">
                            {course.enrollmentProgress}%
                          </p>
                        </div>
                        <div className="space-y-2">
                        {continueHref && (
                          <Button asChild className="w-full bg-blue-700 hover:bg-blue-800 text-white">
                            <Link href={continueHref}>
                              <Play className="w-4 h-4 mr-2" />
                              {course.enrollmentProgress === 0 ? t("course.startLearning", locale) : course.enrollmentProgress === 100 ? t("course.restart", locale) : t("course.continue", locale)}
                            </Link>
                          </Button>
                        )}
                        {course.enrollmentProgress === 100 && course.hasCertificate && (
                          <Button asChild variant="outline" className="w-full border-amber-500 dark:border-amber-600 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30">
                            <Link href={`/certificate/${courseId}`}>
                              <FileCheck className="w-4 h-4 mr-2" />
                              {t("course.getCertificate", locale)}
                            </Link>
                          </Button>
                        )}
                        </div>
                      </div>
                    ) : (
                      <div>
                        <div className="mb-4">
                          {course.price === 0 ? (
                            <span className="text-3xl font-bold text-green-600">
                              {t("course.free", locale)}
                            </span>
                          ) : (
                            <div>
                              <div className="flex items-baseline gap-2">
                                <span className="text-3xl font-bold">
                                  {formatCurrency(promoCodeValid && promoFinalPrice !== null ? promoFinalPrice : course.price, "RUB", locale)}
                                </span>
                                {promoCodeValid && promoFinalPrice !== null && promoFinalPrice < course.price ? (
                                  <span className="text-lg text-muted-foreground line-through">
                                    {formatCurrency(course.price, "RUB", locale)}
                                  </span>
                                ) : (
                                  course.oldPrice && (
                                    <span className="text-lg text-muted-foreground line-through">
                                      {formatCurrency(course.oldPrice, "RUB", locale)}
                                    </span>
                                  )
                                )}
                              </div>
                              {promoCodeValid && promoDiscount > 0 ? (
                                <Badge className="mt-1 bg-green-100 text-green-700 border-0">
                                  {t("course.promoApplied", locale)} −{formatCurrency(promoDiscount, "RUB", locale)}
                                </Badge>
                              ) : (
                                course.oldPrice && (
                                  <Badge className="mt-1 bg-red-100 text-red-700 border-0">
                                    {t("course.discount", locale)}{" "}
                                    {Math.round(
                                      ((course.oldPrice - course.price) /
                                        course.oldPrice) *
                                        100
                                    )}
                                    %
                                  </Badge>
                                )
                              )}
                            </div>
                          )}
                        </div>

                        {course.price > 0 && (
                          <div className="space-y-3 mb-4">
                            <p className="text-sm font-medium">{t("course.paymentMethod", locale)}</p>
                            {paymentOptionsLoading ? (
                              <div className="flex items-center gap-2 text-sm text-muted-foreground py-3">
                                <Loader2 className="w-4 h-4 animate-spin" />
                                {t("common.loading", locale)}
                              </div>
                            ) : (
                              <PaymentMethodSelector
                                value={selectedPayment}
                                onChange={setPaymentMethod}
                                options={paymentOptions}
                              />
                            )}
                          </div>
                        )}

                        {course.price > 0 && (
                          <div className="space-y-2 mb-4">
                            <p className="text-sm font-medium">{t("course.promoTitle", locale)}</p>
                            <div className="flex gap-2">
                              <Input
                                value={promoCode}
                                onChange={(e) => { setPromoCode(e.target.value); if (promoCodeValid) clearPromo(); }}
                                placeholder={t("course.promoPlaceholder", locale)}
                                disabled={promoCodeValid === true}
                                className="flex-1"
                              />
                              {promoCodeValid === true ? (
                                <Button type="button" variant="outline" onClick={clearPromo}>
                                  {t("course.promoRemove", locale)}
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  variant="outline"
                                  onClick={validatePromo}
                                  disabled={promoLoading || !promoCode.trim()}
                                >
                                  {promoLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : t("course.promoApply", locale)}
                                </Button>
                              )}
                            </div>
                            {promoCodeValid === true && promoDiscount > 0 && (
                              <p className="text-xs text-green-600">
                                {t("course.promoApplied", locale)}: −{formatCurrency(promoDiscount, "RUB", locale)}
                              </p>
                            )}
                            {promoCodeValid === false && promoError && (
                              <p className="text-xs text-red-600">{promoError}</p>
                            )}
                          </div>
                        )}

                        <Button
                          className={`w-full bg-blue-700 hover:bg-blue-800 text-white relative overflow-hidden ${course.price === 0 ? 'shadow-lg shadow-blue-500/25' : ''}`}
                          size="lg"
                          onClick={handleEnroll}
                          disabled={enrolling}
                        >
                          {enrolling && (
                            <>
                              <span className="absolute inset-0 bg-blue-800 animate-pulse" />
                              <Loader2 className="w-4 h-4 mr-2 animate-spin relative z-10" />
                            </>
                          )}
                          <span className="relative z-10">
                            {enrolling
                              ? t("course.loading", locale)
                              : course.price === 0
                              ? t("course.enrollFree", locale)
                              : t("course.enrollPay", locale)}
                          </span>
                        </Button>
                      </div>
                    )}

                    <div className="mt-4 text-xs text-muted-foreground space-y-1">
                    <p>✅ {course.totalLessons} {t("course.lessons", locale)}</p>
                    {course.freeLessons > 0 && (
                      <p>✅ {t("course.freeLessonsCount", locale).replace("{{count}}", String(course.freeLessons))}</p>
                    )}
                      <p>✅ {course.duration || `${course.totalDuration} ${t("course.min", locale)}`} {t("course.learning", locale)}</p>
                      {course.hasCertificate && <p>✅ {t("common.certificate", locale)}</p>}
                    </div>
                  </CardContent>
                </Card>
              </div>
            </div>
          </aside>
          <div className="space-y-8 lg:col-span-2 lg:col-start-1 lg:row-start-1">
            {/* Чему вы научитесь */}
            {whatYouLearn.length > 0 && (
              <div>
                <h2 className="text-xl font-bold mb-4">{t("course.whatYouLearn", locale)}</h2>
                <Card className="border shadow-sm">
                  <CardContent className="p-5">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {whatYouLearn.map((item: string, i: number) => (
                        <div key={i} className="flex items-start gap-2.5">
                          <CheckCircle2 className="w-5 h-5 text-blue-600 mt-0.5 shrink-0" />
                          <span className="text-sm">{item}</span>
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              </div>
            )}

            {/* Описание */}
            <div>
              <h2 className="text-xl font-bold mb-4">{t("course.aboutCourse", locale)}</h2>
              {course.description?.trim() ? (
                <LessonContent content={course.description} locale={locale} />
              ) : (
                <p className="text-sm text-muted-foreground">{course.shortDesc}</p>
              )}
              {course.tags && (
                <div className="flex flex-wrap gap-2 mt-4">
                  {course.tags.split(",").map((tag) => tag.trim()).filter(Boolean).map((tag) => (
                    <Badge key={tag} variant="outline" className="text-xs">
                      {tag}
                    </Badge>
                  ))}
                </div>
              )}
            </div>

            {/* Требования */}
            {requirements.length > 0 && (
              <div>
                <h2 className="text-xl font-bold mb-4">{t("course.requirements", locale)}</h2>
                <ul className="space-y-2">
                  {requirements.map((req: string, i: number) => (
                    <li key={i} className="flex items-start gap-2 text-sm text-muted-foreground">
                      <span className="text-muted-foreground">•</span>
                      {req}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Программа курса */}
            <CourseCurriculum course={course} courseId={courseId} locale={locale} />

            {/* Преподаватель */}
            <div>
              <h2 className="text-xl font-bold mb-4">{t("course.instructor", locale)}</h2>
              <Card className="border-0 shadow-sm">
                <CardContent className="p-4 flex items-center gap-4">
                  <div className="w-16 h-16 bg-violet-100 dark:bg-violet-900/30 rounded-full flex items-center justify-center text-violet-700 dark:text-violet-400 font-bold text-xl">
                    {getInitials(course.teacher?.name, "T")}
                  </div>
                  <div>
                    <h3 className="font-semibold">
                      {course.teacher?.name || t("common.instructor", locale)}
                    </h3>
                    {course.teacher?.bio && (
                      <p className="text-sm text-muted-foreground mt-1 max-w-md">
                        {course.teacher.bio}
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>

            {/* Отзывы */}
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-bold">
                  {t("course.reviews", locale)} ({reviewsData?.pagination?.total ?? course?.reviewCount ?? 0})
                </h2>
              </div>

              {/* Рейтинг-разбивка */}
              {reviews.length > 0 && (
                <Card className="border-0 shadow-sm mb-6">
                  <CardContent className="p-4">
                    <div className="flex gap-6">
                      <div className="text-center">
                        <div className="text-4xl font-bold">{course.rating}</div>
                        <div className="flex items-center gap-0.5 mt-1" aria-label={`${course.rating} out of 5`}>
                          {Array.from({ length: 5 }).map((_, i) => (
                            <Star
                              key={i}
                              aria-hidden="true"
                              className={`w-4 h-4 ${
                                i < Math.round(course.rating)
                                  ? "fill-amber-400 text-amber-400"
                                  : "text-gray-300"
                              }`}
                            />
                          ))}
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">
                          {reviewsData?.pagination?.total ?? course?.reviewCount ?? 0} {t("course.reviewsCount", locale)}
                        </p>
                      </div>
                      <div className="flex-1 space-y-1">
                        {ratingBreakdown.map(({ star, count, pct }) => (
                          <div key={star} className="flex items-center gap-2 text-sm">
                            <span className="w-3 text-right">{star}</span>
                            <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                            <div className="flex-1 h-2 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-amber-400 rounded-full transition-all"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="w-8 text-xs text-muted-foreground text-right">{count}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* Список отзывов */}
              {reviews.length > 0 ? (
                <div className="space-y-4">
                  {reviews.map((review: ReviewItem) => (
                    <Card key={review.id} className="border-0 shadow-sm">
                      <CardContent className="p-4">
                        <div className="flex items-center gap-3 mb-2">
                          <div className="w-8 h-8 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 rounded-full flex items-center justify-center text-xs font-semibold">
                            {getInitials(review.user?.name, "U")}
                          </div>
                          <div className="flex-1">
                            <span className="text-sm font-medium">
                              {review.user?.name}
                            </span>
                            <div className="flex items-center gap-1" aria-label={`${review.rating} out of 5`}>
                              {Array.from({ length: 5 }).map((_, i) => (
                                <Star
                                  key={i}
                                  aria-hidden="true"
                                  className={`w-3 h-3 ${
                                    i < review.rating
                                      ? "fill-amber-400 text-amber-400"
                                      : "text-gray-300"
                                  }`}
                                />
                              ))}
                            </div>
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {review.createdAt
                              ? formatDate(review.createdAt, locale)
                              : ""}
                          </span>
                        </div>
                        {review.comment && (
                          <p className="text-sm text-muted-foreground whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: sanitizeContent(review.comment) }} />
                        )}
                      </CardContent>
                    </Card>
                  ))}

                  {/* Пагинация отзывов */}
                  {reviewsData?.pagination && reviewsData.pagination.totalPages > 1 && (
                    <Pagination className="mt-6">
                      <PaginationContent>
                        <PaginationItem>
                          <PaginationPrevious
                            href="#"
                            onClick={(e) => { e.preventDefault(); setReviewPage((p) => Math.max(1, p - 1)); }}
                          />
                        </PaginationItem>
                        {Array.from({ length: reviewsData.pagination.totalPages }, (_, i) => i + 1)
                          .filter((p) => p === 1 || p === reviewsData.pagination.totalPages || Math.abs(p - reviewPage) <= 1)
                          .map((p, idx, arr) => (
                            <React.Fragment key={p}>
                              {idx > 0 && arr[idx - 1] !== p - 1 && (
                                <PaginationItem>
                                  <PaginationEllipsis />
                                </PaginationItem>
                              )}
                              <PaginationItem>
                                <PaginationLink
                                  href="#"
                                  isActive={p === reviewPage}
                                  onClick={(e) => { e.preventDefault(); setReviewPage(p); }}
                                >
                                  {p}
                                </PaginationLink>
                              </PaginationItem>
                            </React.Fragment>
                          ))}
                        <PaginationItem>
                          <PaginationNext
                            href="#"
                            onClick={(e) => { e.preventDefault(); setReviewPage((p) => Math.min(reviewsData.pagination.totalPages, p + 1)); }}
                          />
                        </PaginationItem>
                      </PaginationContent>
                    </Pagination>
                  )}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-6">
                  {t("course.noReviews", locale)}
                </p>
              )}

              {/* Форма отзыва */}
              {course.isEnrolled && (
                <div className="mt-6">
                  <ReviewForm
                    courseId={courseId}
                    onReviewSubmitted={() => invalidateCourse()}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
    </>
  );
}

function CourseCurriculum({
  course,
  courseId,
  locale,
}: {
  course: CourseDetail;
  courseId: string;
  locale: Locale;
}) {
  const modules = course.modules ?? [];
  const [openModules, setOpenModules] = useState<Set<string>>(() => {
    const next = modules.find((module) => module.lessons?.some((lesson) => !lesson.completed));
    const id = next?.id ?? modules[0]?.id;
    return new Set(id ? [id] : []);
  });
  const allExpanded = modules.length > 0 && modules.every((module) => openModules.has(module.id));

  const setModuleOpen = (moduleId: string, open: boolean) => {
    setOpenModules((prev) => {
      if (prev.has(moduleId) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(moduleId);
      else next.delete(moduleId);
      return next;
    });
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 className="text-xl font-bold">
          {t("course.curriculum", locale)} ({modules.length} {t("course.modules", locale)})
        </h2>
        {modules.length > 1 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={allExpanded}
            onClick={() => {
              setOpenModules(allExpanded ? new Set() : new Set(modules.map((module) => module.id)));
            }}
          >
            {allExpanded ? t("course.collapseCurriculum", locale) : t("course.expandCurriculum", locale)}
          </Button>
        )}
      </div>
      <div className="space-y-2">
        {modules.map((module, mIdx) => {
          const lessonCount = module.lessons?.length ?? 0;
          const moduleMinutes = (module.lessons ?? []).reduce((sum, lesson) => sum + (lesson.duration || 0), 0);
          return (
            <details
              key={module.id}
              open={openModules.has(module.id)}
              onToggle={(event) => setModuleOpen(module.id, event.currentTarget.open)}
              className="group rounded-lg border px-4"
            >
              <summary className="flex cursor-pointer list-none items-center gap-3 py-4 [&::-webkit-details-marker]:hidden">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-100 text-sm font-semibold text-violet-700 dark:bg-violet-900/30 dark:text-violet-400">
                  {mIdx + 1}
                </span>
                <span className="min-w-0 flex-1 text-left">
                  <span className="block text-sm font-semibold">{module.title}</span>
                  <span className="block text-xs font-normal text-muted-foreground">
                    {lessonCount} {t("course.lessons", locale)}
                    {moduleMinutes > 0 ? ` · ${moduleMinutes} ${t("course.min", locale)}` : ""}
                  </span>
                </span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
              </summary>
              <div className="space-y-1 pb-4">
                {module.lessons?.map((lesson) => {
                  const canAccess = lesson.isFree || course.isEnrolled;
                  const rowClass = `flex w-full items-center gap-3 rounded-lg p-2 text-left ${
                    canAccess
                      ? "hover:bg-gray-50 dark:hover:bg-gray-800"
                      : "opacity-60"
                  }`;
                  const body = (
                    <>
                      {lesson.completed ? (
                        <CheckCircle2 className="h-5 w-5 shrink-0 text-blue-600" />
                      ) : canAccess ? (
                        <span className="shrink-0 text-violet-600">{lessonTypeIcon(lesson.type, "h-5 w-5")}</span>
                      ) : (
                        <Lock className="h-5 w-5 shrink-0 text-gray-400" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{lesson.title}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {t(`course.step.type.${lesson.type}`, locale)}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {lesson.isFree && (
                          <Badge
                            variant="outline"
                            className="border-green-300 text-[10px] text-green-600 dark:border-green-700 dark:text-green-400"
                          >
                            {t("course.free", locale)}
                          </Badge>
                        )}
                        {lesson.duration > 0 && (
                          <span className="text-xs text-muted-foreground">
                            {lesson.duration} {t("course.min", locale)}
                          </span>
                        )}
                      </span>
                    </>
                  );

                  if (!canAccess) {
                    return (
                      <button
                        key={lesson.id}
                        type="button"
                        className={rowClass}
                        onClick={() => toast.error(t("course.step.enrollFirst", locale))}
                      >
                        {body}
                      </button>
                    );
                  }

                  return (
                    <Link
                      key={lesson.id}
                      href={`/course/${courseId}/lesson/${lesson.id}`}
                      className={rowClass}
                    >
                      {body}
                    </Link>
                  );
                })}
              </div>
            </details>
          );
        })}
      </div>
    </div>
  );
}

