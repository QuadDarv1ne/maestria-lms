import { NextRequest, NextResponse } from "next/server";
import { db, Prisma, getDatabaseProvider } from "@/lib/db";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { handleApiError } from "@/lib/api-errors";
import { parsePagination } from "@/lib/utils";
import { cacheGet, cacheSet, generateCacheKey, createCacheHeaders } from "@/lib/cache";
import { validateSearchParams } from "@/lib/api-validation";
import { coursesListQuerySchema } from "./_validation";

export const runtime = "nodejs";

const checkRateLimit = rateLimit("courses", RATE_LIMITS.default);

// Explicit include object so Prisma derives the full payload type of the
// course list query (previously annotated with `any`).
const COURSE_LIST_INCLUDE = {
  teacher: {
    select: {
      id: true,
      name: true,
      image: true,
    },
  },
  category: {
    select: {
      id: true,
      name: true,
      slug: true,
      icon: true,
      color: true,
    },
  },
  _count: {
    select: {
      enrollments: true,
      reviews: true,
      modules: true,
    },
  },
} satisfies Prisma.CourseInclude;

// GET: Список всех опубликованных курсов с фильтрами
export async function GET(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const { searchParams } = new URL(request.url);

    // Validate query parameters
    const validated = validateSearchParams(searchParams, coursesListQuerySchema);
    if (validated instanceof NextResponse) return validated;
    const { ids } = validated;

    // Batch fetch by IDs - lightweight response for bookmark/title fetching
    if (ids) {
      // Bound the lookup: an unbounded `in` list would let a single request
      // push an arbitrarily large query at the database.
      const MAX_LOOKUP_IDS = 100;
      const idList = ids
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
        .slice(0, MAX_LOOKUP_IDS);
      const courses = await db.course.findMany({
        where: { id: { in: idList }, isPublished: true },
        select: { id: true, title: true, slug: true },
      });
      return NextResponse.json({ courses }, { status: 200 });
    }

    // Generate cache key from query params
    const cacheKey = generateCacheKey("courses:list", {
      category: searchParams.get("category"),
      search: searchParams.get("search"),
      level: searchParams.get("level"),
      freeOnly: searchParams.get("freeOnly"),
      page: searchParams.get("page"),
      limit: searchParams.get("limit"),
      sortBy: searchParams.get("sortBy"),
    });

    // Define response type for cache
    type CoursesResponse = {
      courses: unknown[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
    };

    // Try to get from cache
    const cached = await cacheGet<CoursesResponse>(cacheKey);
    if (cached) {
      return NextResponse.json(cached, {
        status: 200,
        headers: {
          ...createCacheHeaders(300, true, 600),
          "X-Cache": "HIT",
        },
      });
    }

    const { category, search, level, freeOnly, sortBy: sortByParam } = validated;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 12, maxLimit: 100 });
    const sortBy = sortByParam || "new";

    // Строим условия фильтрации
    const where: Prisma.CourseWhereInput = {
      isPublished: true,
    };

    if (category) {
      // Поиск по slug категории
      const categoryRecord = await db.category.findUnique({
        where: { slug: category },
      });
      // If the category does not exist, no course can match it. Force an empty
      // result instead of silently dropping the filter (which returned every
      // course and looked like the filter was ignored).
      where.categoryId = categoryRecord ? categoryRecord.id : "__no_such_category__";
    }

    if (level) {
      where.level = level;
    }

    if (freeOnly === "true") {
      where.price = 0;
    }

    if (search) {
      // Use case-insensitive search for PostgreSQL; SQLite/MongoDB handle this natively
      const provider = getDatabaseProvider();
      const searchFilter = provider === "postgresql"
        ? { contains: search, mode: "insensitive" as const }
        : { contains: search };
      where.OR = [
        { title: searchFilter },
        { description: searchFilter },
        { shortDesc: searchFilter },
      ];
    }

    // Сортировка
    const orderByMap: Record<string, Prisma.CourseOrderByWithRelationInput> = {
      popular: { studentCount: Prisma.SortOrder.desc },
      new: { createdAt: Prisma.SortOrder.desc },
      rating: { rating: Prisma.SortOrder.desc },
      priceAsc: { price: Prisma.SortOrder.asc },
      priceDesc: { price: Prisma.SortOrder.desc },
    };
    const orderBy: Prisma.CourseOrderByWithRelationInput[] = [
      { isFeatured: Prisma.SortOrder.desc },
      ...(sortBy && orderByMap[sortBy] ? [orderByMap[sortBy]] : [{ createdAt: Prisma.SortOrder.desc }]),
    ];

    // Получаем курсы с дополнительной информацией
    const [courses, total] = await Promise.all([
      db.course.findMany({
        where,
        include: COURSE_LIST_INCLUDE,
        orderBy,
        skip,
        take: limit,
      }),
      db.course.count({ where }),
    ]);

    // Batch-fetch lesson counts and durations for all courses in one query
    const courseIds = courses.map((c) => c.id);
    const lessonStats = courseIds.length > 0
      ? await db.lesson.groupBy({
          by: ["moduleId"],
          where: { module: { courseId: { in: courseIds } } },
          _count: { id: true },
          _sum: { duration: true },
        })
      : [];

    // Map module stats to course IDs via module lookup
    const moduleIds = lessonStats.map((s) => s.moduleId);
    const modulesToCourse = moduleIds.length > 0
      ? await db.module.findMany({
          where: { id: { in: moduleIds } },
          select: { id: true, courseId: true },
        })
      : [];
    const moduleCourseMap = new Map(modulesToCourse.map((m) => [m.id, m.courseId]));

    // Aggregate per course
    const courseLessonStats = new Map<string, { totalLessons: number; totalDuration: number }>();
    for (const stat of lessonStats) {
      const courseId = moduleCourseMap.get(stat.moduleId);
      if (!courseId) continue;
      const existing = courseLessonStats.get(courseId) || { totalLessons: 0, totalDuration: 0 };
      existing.totalLessons += stat._count.id;
      existing.totalDuration += stat._sum.duration || 0;
      courseLessonStats.set(courseId, existing);
    }

    // Вычисляем дополнительные данные для каждого курса
    const coursesWithStats = courses.map((course) => {
      const stats = courseLessonStats.get(course.id) || { totalLessons: 0, totalDuration: 0 };

      return {
        id: course.id,
        title: course.title,
        slug: course.slug,
        description: course.description,
        shortDesc: course.shortDesc,
        image: course.image,
        price: course.price,
        oldPrice: course.oldPrice,
        currency: course.currency,
        level: course.level,
        duration: course.duration,
        language: course.language,
        isFeatured: course.isFeatured,
        hasCertificate: course.hasCertificate,
        rating: course.rating,
        reviewCount: course._count.reviews,
        studentCount: course._count.enrollments,
        tags: course.tags,
        teacher: course.teacher,
        category: course.category,
        totalLessons: stats.totalLessons,
        totalDuration: stats.totalDuration,
        modulesCount: course._count.modules,
        createdAt: course.createdAt,
      };
    });

    const responseData = {
      courses: coursesWithStats,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };

    // Cache the response for 5 minutes
    await cacheSet(cacheKey, responseData, {
      ttl: 5 * 60 * 1000,
      tags: ["courses", "catalog"],
    });

    return NextResponse.json(responseData, {
      status: 200,
      headers: {
        ...createCacheHeaders(300, true, 600),
        "X-Cache": "MISS",
      },
    });
  } catch (error: unknown) {
    return handleApiError(error, { route: "courses" });
  }
}
