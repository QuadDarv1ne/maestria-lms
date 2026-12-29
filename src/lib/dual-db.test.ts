import { describe, it, expect } from "vitest";
import {
  resolveDualDbConfig,
  toIsoTimestamp,
  compareTimestamps,
  convertValue,
} from "@/lib/dual-db";

describe("resolveDualDbConfig", () => {
  it("enables dual mode for postgres DATABASE_URL + turso URL", () => {
    const config = resolveDualDbConfig({
      tursoUrl: "libsql://db-org.turso.io",
      databaseUrl: "postgresql://u:p@host:5432/db",
    });
    expect(config.syncEnabled).toBe(true);
    expect(config.primary).toBe("turso");
    expect(config.secondary).toBe("postgres");
  });

  it("prefers TURSO_DATABASE_URL over a libsql:// DATABASE_URL", () => {
    const config = resolveDualDbConfig({
      tursoUrl: "libsql://primary.turso.io",
      databaseUrl: "libsql://secondary.turso.io",
    });
    expect(config.tursoUrl).toBe("libsql://primary.turso.io");
    // Only libsql URLs, no postgres — sync stays off.
    expect(config.syncEnabled).toBe(false);
  });

  it("falls back to a libsql:// DATABASE_URL as the turso side", () => {
    const config = resolveDualDbConfig({
      databaseUrl: "libsql://db.turso.io",
    });
    expect(config.tursoUrl).toBe("libsql://db.turso.io");
    expect(config.primary).toBe("turso");
    expect(config.syncEnabled).toBe(false);
  });

  it("is postgres-primary when only DATABASE_URL points at postgres", () => {
    const config = resolveDualDbConfig({
      databaseUrl: "postgresql://u:p@host/db",
    });
    expect(config.primary).toBe("postgres");
    expect(config.syncEnabled).toBe(false);
    expect(config.postgresUrl).toBe("postgresql://u:p@host/db");
  });

  it("keeps sync off when both URLs name the same engine", () => {
    const config = resolveDualDbConfig({
      tursoUrl: "libsql://a.turso.io",
      databaseUrl: "mysql://ignored",
    });
    expect(config.syncEnabled).toBe(false);
    expect(config.postgresUrl).toBeUndefined();
  });

  it("ignores empty/whitespace env values", () => {
    const config = resolveDualDbConfig({
      tursoUrl: "   ",
      databaseUrl: "",
    });
    expect(config.tursoUrl).toBeUndefined();
    expect(config.primary).toBe("postgres");
    expect(config.syncEnabled).toBe(false);
  });
});

describe("toIsoTimestamp", () => {
  it("normalises sqlite-style offsets to ISO UTC", () => {
    expect(toIsoTimestamp("2026-08-02T17:13:41.662+00:00")).toBe(
      "2026-08-02T17:13:41.662Z",
    );
  });

  it("accepts the space-separated sqlite format", () => {
    expect(toIsoTimestamp("2026-08-02 17:13:41+00:00")).toBe(
      "2026-08-02T17:13:41.000Z",
    );
  });

  it("converts Date objects and epoch numbers", () => {
    expect(toIsoTimestamp(new Date("2026-01-01T00:00:00Z"))).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(toIsoTimestamp(1767225600000)).toBe("2026-01-01T00:00:00.000Z");
  });

  it("returns null for nullish and invalid input", () => {
    expect(toIsoTimestamp(null)).toBeNull();
    expect(toIsoTimestamp(undefined)).toBeNull();
    expect(toIsoTimestamp("not-a-date")).toBeNull();
    expect(toIsoTimestamp("")).toBeNull();
    expect(toIsoTimestamp({})).toBeNull();
  });
});

describe("compareTimestamps", () => {
  it("orders timestamps regardless of offset spelling", () => {
    expect(
      compareTimestamps("2026-08-02T17:13:41.662Z", "2026-08-02T17:13:41.662+00:00"),
    ).toBe(0);
    expect(
      compareTimestamps("2026-08-02T17:13:41.662Z", "2026-08-02T18:00:00.000Z"),
    ).toBeLessThan(0);
  });

  it("treats missing values as oldest", () => {
    expect(compareTimestamps(null, "2026-01-01T00:00:00Z")).toBeLessThan(0);
    expect(compareTimestamps("2026-01-01T00:00:00Z", null)).toBeGreaterThan(0);
    expect(compareTimestamps(null, null)).toBe(0);
  });
});

describe("convertValue", () => {
  it("maps booleans to 0/1 for turso and keeps them for postgres", () => {
    expect(convertValue(true, "turso")).toBe(1);
    expect(convertValue(false, "turso")).toBe(0);
    expect(convertValue(true, "postgres")).toBe(true);
  });

  it("converts dates to ISO strings for both engines", () => {
    expect(convertValue(new Date("2026-01-01T00:00:00Z"), "turso")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(convertValue(new Date("2026-01-01T00:00:00Z"), "postgres")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });

  it("stringifies objects (json payloads) and passes through primitives", () => {
    expect(convertValue({ a: 1 }, "turso")).toBe('{"a":1}');
    expect(convertValue(42, "postgres")).toBe(42);
    expect(convertValue("text", "turso")).toBe("text");
  });

  it("maps null/undefined to null", () => {
    expect(convertValue(null, "turso")).toBeNull();
    expect(convertValue(undefined, "postgres")).toBeNull();
  });
});
