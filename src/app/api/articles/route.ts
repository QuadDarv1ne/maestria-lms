import { NextRequest, NextResponse } from "next/server";
import { db, Prisma, getDatabaseProvider } from "@/lib/db";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { handleApiError } from "@/lib/api-errors";
import { parsePagination } from "@/lib/utils";
import { getAuthSession, requireAuth, authErrorResponse } from "@/lib/auth";
import { z } from "zod";
import { sanitizeText } from "@/lib/sanitize";
import { sanitizeStoredArticleContent } from "@/lib/lesson-content";
import { cacheGet, cacheSet, cacheInvalidateByTag, generateCacheKey, createCacheHeaders } from "@/lib/cache";
import { log } from "@/lib/logger";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("articles", RATE_LIMITS.default);

const createArticleSchema = z.object({
  title: z.string().min(1, "Заголовок обязателен").max(200),
  slug: z.string().min(1, "Slug обязателен").max(200).regex(/^[a-z0-9-]+$/, "Slug может содержать только латинские буквы, цифры и дефис"),
  content: z.string().min(1, "Содержание обязательно"),
  excerpt: z.string().max(500).optional().nullable(),
  image: z.string().url("Неверный URL изображения").optional().nullable(),
  category: z.string().min(1, "Категория обязательна"),
  tags: z.string().optional().nullable(),
  readTime: z.number().int().min(1).max(120).optional(),
  isPublished: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
});

export async function GET(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  
  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get("category");
    const search = searchParams.get("search");
    const tag = searchParams.get("tag");
    const featured = searchParams.get("featured");
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 12, maxLimit: 100 });
    const sortBy = searchParams.get("sortBy") || "new";

    // Generate cache key
    const cacheKey = generateCacheKey("articles:list", {
      category,
      search,
      tag,
      featured,
      page,
      limit,
      sortBy,
    });

    // Define response type for cache
    type ArticlesResponse = {
      articles: unknown[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
    };

    // Try cache first (Redis or memory fallback)
    const cached = await cacheGet<ArticlesResponse>(cacheKey);
    if (cached) {
      return NextResponse.json(cached, {
        status: 200,
        headers: {
          ...createCacheHeaders(300, true, 600),
          "X-Cache": "HIT",
        },
      });
    }

    const where: Prisma.ArticleWhereInput = {
      isPublished: true,
    };

    if (category && category !== "all") {
      where.category = category;
    }

    if (featured === "true") {
      where.isFeatured = true;
    }

    if (search) {
      // Use case-insensitive search for PostgreSQL; SQLite handles this natively
      const provider = getDatabaseProvider();
      const searchFilter = provider === "postgresql"
        ? { contains: search, mode: "insensitive" as const }
        : { contains: search };
      where.OR = [
        { title: searchFilter },
        { excerpt: searchFilter },
        { content: searchFilter },
      ];
    }

    if (tag) {
      where.tags = { contains: tag };
    }

    const orderByMap: Record<string, Prisma.ArticleOrderByWithRelationInput> = {
      new: { createdAt: Prisma.SortOrder.desc },
      popular: { views: Prisma.SortOrder.desc },
      featured: { isFeatured: Prisma.SortOrder.desc },
    };

    const orderBy: Prisma.ArticleOrderByWithRelationInput[] = [
      { isFeatured: Prisma.SortOrder.desc },
      ...(sortBy && orderByMap[sortBy] ? [orderByMap[sortBy]] : [{ createdAt: Prisma.SortOrder.desc }]),
    ];

    // Fetch with error handling - ensure we always return something
    let articles: unknown[] = [];
    let total = 0;

    try {
      [articles, total] = await Promise.all([
        db.article.findMany({
          where,
          select: {
            id: true,
            title: true,
            slug: true,
            excerpt: true,
            image: true,
            category: true,
            tags: true,
            readTime: true,
            views: true,
            isPublished: true,
            isFeatured: true,
            createdAt: true,
            updatedAt: true,
            authorId: true,
            author: {
              select: {
                id: true,
                name: true,
                image: true,
                role: true,
              },
            },
          },
          orderBy,
          skip,
          take: limit,
        }),
        db.article.count({ where }),
      ]);
    } catch (dbError: unknown) {
      // A database outage used to be reported as "no articles" and then cached
      // for five minutes, so the blog stayed empty even after the database
      // recovered. Surface the outage and never cache a degraded response.
      log.error("Database query failed for articles list", {
        error: dbError instanceof Error ? dbError.message : String(dbError),
      });
      return NextResponse.json(
        { error: "Контент временно недоступен", code: "content_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    const responseData: ArticlesResponse = {
      articles,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };

    // Cache for 5 minutes
    await cacheSet(cacheKey, responseData, {
      ttl: 5 * 60 * 1000,
      tags: ["articles", "blog"],
    });

    return NextResponse.json(responseData, {
      status: 200,
      headers: {
        ...createCacheHeaders(300, true, 600),
        "X-Cache": "MISS",
      },
    });
  } catch (error: unknown) {
    log.error("[articles:GET] Failed to fetch articles", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      {
        error: "Контент временно недоступен",
        code: "content_unavailable",
        articles: [],
        pagination: { page: 1, limit: 12, total: 0, totalPages: 0 },
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;

  try {
    const session = await getAuthSession();
    if (!requireAuth(session)) return authErrorResponse();

    if (!["teacher", "admin"].includes(session.user.role)) {
      return NextResponse.json({ error: "Доступ запрещён" }, { status: 403 });
    }

    const body = await request.json();
    const validation = createArticleSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Ошибка валидации" },
        { status: 400 }
      );
    }

    const { title, slug, content, excerpt, image, category, tags, readTime, isPublished, isFeatured } = validation.data;

    const article = await db.article.create({
      data: {
        title,
        slug,
        content: sanitizeStoredArticleContent(content) ?? "",
        excerpt: excerpt ? sanitizeText(excerpt, 500) || null : null,
        image: image ?? null,
        category,
        tags: tags ?? null,
        readTime: readTime ?? 5,
        isPublished: isPublished ?? false,
        isFeatured: isFeatured ?? false,
        authorId: session.user.id,
      },
    });

    // Invalidate article caches
    await cacheInvalidateByTag("articles");
    await cacheInvalidateByTag("blog");

    return NextResponse.json(article, { status: 201 });
  } catch (error: unknown) {
    return handleApiError(error, { route: "articles" });
  }
}
