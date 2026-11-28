"use client";

import React from "react";
import Image from "next/image";
import { useAppStore } from "@/lib/store";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Clock, Eye, User } from "lucide-react";

// Solid, opaque variants for badges placed ON TOP of the cover image, where a
// translucent tinted background is unreadable against a busy photo. White text
// on a saturated fill keeps contrast regardless of the image behind it.
const categorySolidColors: Record<string, string> = {
  development: "bg-blue-600 text-white",
  testing: "bg-purple-600 text-white",
  databases: "bg-green-600 text-white",
  ai: "bg-amber-600 text-white",
  "3d-modeling": "bg-pink-600 text-white",
  security: "bg-red-600 text-white",
  devops: "bg-cyan-600 text-white",
  career: "bg-indigo-600 text-white",
};

const categoryIcons: Record<string, string> = {
  development: "💻",
  testing: "🧪",
  databases: "🗄️",
  ai: "🤖",
  "3d-modeling": "🎨",
  security: "🔒",
  devops: "⚙️",
  career: "🚀",
};

interface ArticleCardProps {
  article: {
    id: string;
    title: string;
    slug: string;
    excerpt: string | null;
    image: string | null;
    category: string;
    tags: string | null;
    readTime: number;
    views: number;
    isFeatured: boolean;
    createdAt: string;
    author: {
      id: string;
      name: string | null;
      image: string | null;
      role: string;
    };
  };
  onClick?: () => void;
}

export const ArticleCard = React.memo(function ArticleCard({ article, onClick }: ArticleCardProps) {
  const locale = useAppStore((s) => s.locale);
  const categoryLabel = t(`blog.category.${article.category}`, locale) || article.category;
  const categoryColor = categorySolidColors[article.category] || "bg-gray-700 text-white";
  const categoryIcon = categoryIcons[article.category] || "📄";

  return (
    <Card
      className="cursor-pointer hover:shadow-lg transition-all hover:-translate-y-1 border-0 shadow-sm overflow-hidden group"
      tabIndex={0}
      role="button"
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick?.(); } }}
    >
      <CardContent className="p-0">
        {/* Cover Image */}
        <div className="relative h-48 overflow-hidden bg-linear-to-br from-blue-500 to-violet-600">
          {article.image ? (
            <Image
              src={article.image}
              alt={article.title}
              fill
              sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
              className="object-cover group-hover:scale-105 transition-transform duration-300"
              loading="lazy"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <span className="text-6xl opacity-30">{categoryIcon}</span>
            </div>
          )}
          <div className="absolute inset-0 bg-linear-to-t from-black/65 via-black/15 to-transparent" />

          {/* Category Badge — solid fill so it stays legible on any cover photo */}
          <Badge className={`absolute top-3 left-3 z-10 border-0 shadow-md ${categoryColor}`}>
            {categoryIcon} {categoryLabel}
          </Badge>

          {/* Featured Badge */}
          {article.isFeatured && (
            <Badge className="absolute top-3 right-3 z-10 bg-amber-600 text-white border-0 shadow-md">
              ⭐ {t("blog.featured", locale)}
            </Badge>
          )}
        </div>

        {/* Content */}
        <div className="p-4 space-y-3">
          {/* Title */}
          <h3 className="font-bold text-lg line-clamp-2 group-hover:text-blue-600 transition-colors">
            {article.title}
          </h3>

          {/* Excerpt */}
          {article.excerpt && (
            <p className="text-sm text-muted-foreground line-clamp-2">
              {article.excerpt}
            </p>
          )}

          {/* Meta Info */}
          <div className="flex items-center gap-4 text-xs text-muted-foreground">
            <div className="flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              <span>{article.readTime} {t("blog.min", locale)}</span>
            </div>
            <div className="flex items-center gap-1">
              <Eye className="w-3.5 h-3.5" />
              <span>{article.views}</span>
            </div>
            <div className="flex items-center gap-1">
              <User className="w-3.5 h-3.5" />
              <span>{article.author.name || t("article.author", locale)}</span>
            </div>
          </div>

          {/* Date */}
          <div className="text-xs text-muted-foreground">
            {formatDate(article.createdAt, locale)}
          </div>
        </div>
      </CardContent>
    </Card>
  );
});
