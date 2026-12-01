"use client";

import React from "react";
import Link from "next/link";
import { useAppStore } from "@/lib/store";
import { t } from "@/lib/i18n";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { CourseImage } from "@/components/CourseImage";
import { levelLabels } from "@/lib/constants";
import { formatCurrency } from "@/lib/utils";
import { Clock, BookOpen, Star, TrendingUp, Percent } from "lucide-react";

const NEW_COURSE_DAYS = 30;
const NEW_COURSE_CUTOFF = Date.now() - NEW_COURSE_DAYS * 24 * 60 * 60 * 1000;

// Solid badge colors for readable text over cover images
const levelSolidColors: Record<string, string> = {
  beginner: "bg-blue-600 text-white",
  intermediate: "bg-amber-600 text-white",
  advanced: "bg-red-600 text-white",
};

interface CourseCardCourse {
  id: string;
  title: string;
  slug?: string;
  image: string | null;
  price: number;
  oldPrice: number | null;
  level: string;
  isFeatured: boolean;
  rating: number;
  createdAt?: string;
  studentCount?: number;
  reviewCount?: number;
  totalLessons: number;
  totalDuration: number;
  teacher?: {
    id: string;
    name: string | null;
    image?: string | null;
  } | null;
  category?: {
    id: string;
    name: string;
    slug: string;
    icon: string | null;
    color?: string | null;
  } | null;
  shortDesc?: string | null;
}

interface CourseCardProps {
  course: CourseCardCourse;
}

export const CourseCard = React.memo(function CourseCard({ course }: CourseCardProps) {
  const locale = useAppStore((s) => s.locale);
  const discount = course.oldPrice && course.oldPrice > course.price
    ? Math.round((1 - course.price / course.oldPrice) * 100)
    : 0;

  const isNew = !!course.createdAt && new Date(course.createdAt).getTime() >= NEW_COURSE_CUTOFF;

  const href = `/course/${course.slug || course.id}`;

  return (
    <Link
      href={href}
      className="group block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
    <Card
      className="h-full cursor-pointer hover:shadow-xl transition-all duration-300 group-hover:-translate-y-1.5 border-0 shadow-sm overflow-hidden"
    >
      <CardContent className="p-0">
        <div className="relative h-40 flex items-center justify-center overflow-hidden bg-linear-to-br from-blue-500 to-violet-600">
          {course.image ? (
            <CourseImage
              src={course.image}
              alt={course.title}
              className="absolute inset-0 w-full h-full object-cover transition-transform duration-500 group-hover:scale-110"
              loading="lazy"
            />
          ) : course.category?.icon ? (
            <span className="text-5xl opacity-50 group-hover:scale-110 transition-transform duration-500">
              {course.category.icon}
            </span>
          ) : null}
          <div className="absolute inset-0 bg-linear-to-t from-black/65 via-black/15 to-transparent" />
          <div className="absolute top-3 left-3 z-10 flex flex-col gap-1.5">
            {course.price === 0 && (
              <Badge className="bg-green-600 text-white border-0 shadow-md">
                {t("catalog.free", locale)}
              </Badge>
            )}
            {course.isFeatured && course.price > 0 && (
              <Badge className="bg-amber-600 text-white border-0 shadow-md">
                <TrendingUp className="w-3 h-3 mr-1" />
                {t("catalog.hit", locale)}
              </Badge>
            )}
            {isNew && (
              <Badge className="bg-blue-600 text-white border-0 shadow-md">
                {t("catalog.new", locale)}
              </Badge>
            )}
            {discount > 0 && (
              <Badge className="bg-red-600 text-white border-0 shadow-md">
                <Percent className="w-3 h-3 mr-1" />
                -{discount}%
              </Badge>
            )}
          </div>
          <Badge
            className={`absolute top-3 right-3 z-10 border-0 shadow-md ${levelSolidColors[course.level] || "bg-gray-700 text-white"}`}
          >
            {t(levelLabels[course.level] || course.level, locale)}
          </Badge>
          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors duration-300 flex items-center justify-center">
            <div className="w-12 h-12 rounded-full bg-white/90 text-blue-700 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all duration-300 transform scale-75 group-hover:scale-100 shadow-lg">
              <BookOpen className="w-5 h-5" />
            </div>
          </div>
        </div>

        <div className="p-4">
          {course.category?.name && (
            <p className="text-xs text-violet-600 font-medium mb-1 group-hover:text-violet-700 transition-colors">
              {course.category.name}
            </p>
          )}
          <h3 className="font-semibold text-sm leading-tight mb-2 line-clamp-2 group-hover:text-blue-700 transition-colors">
            {course.title}
          </h3>
          {course.shortDesc && (
            <p className="text-xs text-muted-foreground mb-2 line-clamp-2">
              {course.shortDesc}
            </p>
          )}
          {course.teacher?.name && (
            <p className="text-xs text-muted-foreground mb-3">
              {course.teacher.name}
            </p>
          )}

          <div className="flex items-center gap-3 text-xs text-muted-foreground mb-3">
            <span className="flex items-center gap-1">
              <Clock className="w-3 h-3" />
              {course.totalDuration} {t("common.minutes", locale)}
            </span>
            <span className="flex items-center gap-1">
              <BookOpen className="w-3 h-3" />
              {course.totalLessons} {t("common.lessons", locale)}
            </span>
          </div>

          <div className="flex items-center justify-between pt-3 border-t border-border/50">
            <div className="flex items-center gap-1 min-w-0">
              {course.rating > 0 || (course.reviewCount ?? 0) > 0 ? (
                <>
                  <Star className="w-4 h-4 fill-amber-400 text-amber-400 shrink-0" />
                  <span className="text-sm font-semibold">{course.rating}</span>
                  {(course.reviewCount ?? 0) > 0 && (
                    <span className="text-xs text-muted-foreground">
                      ({course.reviewCount})
                    </span>
                  )}
                </>
              ) : (
                <span className="text-xs text-muted-foreground truncate">
                  {t("catalog.noRating", locale)}
                </span>
              )}
            </div>
            <div>
              {course.price === 0 ? (
                <span className="text-sm font-semibold text-green-600">
                  {t("common.free", locale)}
                </span>
              ) : (
                <div className="flex items-center gap-2">
                  {course.oldPrice && (
                    <span className="text-xs text-muted-foreground line-through">
                      {formatCurrency(course.oldPrice, "RUB", locale)}
                    </span>
                  )}
                  <span className="text-sm font-bold text-foreground">
                    {formatCurrency(course.price, "RUB", locale)}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
    </Link>
  );
});

CourseCard.displayName = "CourseCard";
