import { describe, expect, it } from "vitest";
import { slugify } from "./types";

describe("slugify", () => {
  it("transliterates a Russian title into a slug the API accepts", () => {
    expect(slugify("Основы Python")).toBe("osnovy-python");
    expect(slugify("Основы Python")).toMatch(/^[a-z0-9-]+$/);
  });

  it("keeps an already valid latin slug", () => {
    expect(slugify("python-beginners")).toBe("python-beginners");
  });

  it("drops symbols that are not allowed in a course address", () => {
    expect(slugify("C++ и базы данных")).toBe("c-i-bazy-dannyh");
  });
});
