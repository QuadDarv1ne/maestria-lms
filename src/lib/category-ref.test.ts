/**
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockFindUnique } = vi.hoisted(() => ({
  mockFindUnique: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    category: {
      findUnique: mockFindUnique,
    },
  },
}));

import { resolveCategoryId } from "@/lib/category-ref";

describe("resolveCategoryId", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
  });

  it("returns an existing uuid without treating it as a slug", async () => {
    mockFindUnique.mockResolvedValue({ id: "11111111-1111-4111-8111-111111111111" });

    const id = await resolveCategoryId("11111111-1111-4111-8111-111111111111");

    expect(id).toBe("11111111-1111-4111-8111-111111111111");
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: "11111111-1111-4111-8111-111111111111" },
      select: { id: true },
    });
  });

  it("resolves a slug to the category id", async () => {
    mockFindUnique.mockResolvedValue({ id: "cat-python" });

    const id = await resolveCategoryId("python");

    expect(id).toBe("cat-python");
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { slug: "python" },
      select: { id: true },
    });
  });

  it("returns null when neither the id nor the slug exists", async () => {
    mockFindUnique.mockResolvedValue(null);

    await expect(resolveCategoryId("missing-slug")).resolves.toBeNull();
    await expect(resolveCategoryId("22222222-2222-4222-8222-222222222222")).resolves.toBeNull();
  });
});
