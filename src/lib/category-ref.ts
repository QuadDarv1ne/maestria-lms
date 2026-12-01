import { db } from "@/lib/db";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Course create/update accept either a category id or its slug.
 * A slug that is not a real category must not be written into the foreign
 * key: Prisma then fails the insert and the API answers 500.
 * Returns the category id, or null when nothing matches.
 */
export async function resolveCategoryId(categoryRef: string): Promise<string | null> {
  if (UUID_RE.test(categoryRef)) {
    const byId = await db.category.findUnique({
      where: { id: categoryRef },
      select: { id: true },
    });
    return byId?.id ?? null;
  }

  const bySlug = await db.category.findUnique({
    where: { slug: categoryRef },
    select: { id: true },
  });
  return bySlug?.id ?? null;
}
