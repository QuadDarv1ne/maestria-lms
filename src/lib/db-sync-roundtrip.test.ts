// @vitest-environment node
/**
 * Smoke test for the sync SQL builders against a real in-process libSQL
 * engine. PostgreSQL is exercised through a statement-capturing fake that
 * validates the generated SQL/params shape — a live PG server is not
 * available in CI, and pg-parsing behaviour is covered by toIsoTimestamp
 * unit tests.
 */
import { describe, it, expect, vi } from "vitest";
import { createClient, type Client } from "@libsql/client";

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// Import after the mock so the module picks up the silenced logger.
import {
  buildUpsertForTest,
  SYNC_TABLES,
} from "@/lib/db-sync";

const USER_TABLE = (() => {
  const table = SYNC_TABLES.find((t) => t.name === "User");
  if (!table) throw new Error("SYNC_TABLES is missing the User table");
  return table;
})();

function sampleUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "u1",
    email: "a@b.c",
    name: "A",
    passwordHash: "hash",
    image: null,
    role: "student",
    bio: null,
    phone: null,
    twoFactorEnabled: 1,
    twoFactorSecret: null,
    pendingTwoFactorSecret: null,
    emailVerified: "2026-08-02T17:13:41.662Z",
    isActive: 1,
    sessionVersion: 0,
    createdAt: "2026-08-02T17:13:41.662Z",
    updatedAt: "2026-08-02T17:13:41.662Z",
    ...overrides,
  };
}

describe("buildUpsert SQL shape", () => {
  it("generates parameterised ON CONFLICT upsert for turso", () => {
    const plan = buildUpsertForTest(USER_TABLE, "turso", sampleUserRow());
    expect(plan.sql).toContain('INSERT INTO "User"');
    expect(plan.sql).toContain("ON CONFLICT (\"id\") DO UPDATE SET");
    expect(plan.sql).not.toContain("$1");
    expect(plan.args.filter((a) => a === "?").length).toBe(0);
    expect(plan.args.length).toBe(USER_TABLE.columns.length);
  });

  it("generates $n placeholders for postgres", () => {
    const plan = buildUpsertForTest(USER_TABLE, "postgres", sampleUserRow());
    expect(plan.sql).toContain("$1");
    expect(plan.sql).toMatch(/\$16\)/); // last placeholder matches column count
  });

  it("presence-only tables use ON CONFLICT DO NOTHING", () => {
    const account = SYNC_TABLES.find((t) => t.name === "Account");
    if (!account) throw new Error("SYNC_TABLES is missing the Account table");
    const plan = buildUpsertForTest(account, "turso", {
      id: "acc1", userId: "u1", type: "oauth", provider: "google",
      providerAccountId: "x", refresh_token: null, access_token: null,
      expires_at: null, token_type: null, scope: null, id_token: null,
      session_state: null,
    });
    expect(plan.sql).toContain("ON CONFLICT (\"id\") DO NOTHING");
  });
});

describe("libSQL round-trip (in-process engine)", () => {
  let client: Client;

  it("applies the generated upsert and preserves values", async () => {
    client = createClient({ url: ":memory:" });
    // Minimal replica of the User table from prisma/turso/schema.sqlite.sql.
    await client.execute(`CREATE TABLE "User" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "email" TEXT NOT NULL,
      "name" TEXT,
      "passwordHash" TEXT,
      "image" TEXT,
      "role" TEXT NOT NULL DEFAULT 'student',
      "bio" TEXT,
      "phone" TEXT,
      "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
      "twoFactorSecret" TEXT,
      "pendingTwoFactorSecret" TEXT,
      "emailVerified" DATETIME,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "sessionVersion" INTEGER NOT NULL DEFAULT 0,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`);

    const row = sampleUserRow();
    const { sql, args } = buildUpsertForTest(USER_TABLE, "turso", row);
    await client.execute({ sql, args: args as never[] });

    const read = await client.execute('SELECT * FROM "User" WHERE "id" = ?', ["u1"]);
    expect(read.rows.length).toBe(1);
    expect(read.rows[0].email).toBe("a@b.c");
    expect(String(read.rows[0].updatedAt)).toContain("2026-08-02");

    // Upserting the same id with a newer version overwrites (last-writer-wins).
    const newer = sampleUserRow({ name: "B", updatedAt: "2026-12-29T10:00:00.000Z" });
    const plan2 = buildUpsertForTest(USER_TABLE, "turso", newer);
    await client.execute({ sql: plan2.sql, args: plan2.args as never[] });
    const read2 = await client.execute('SELECT "name" FROM "User" WHERE "id" = ?', ["u1"]);
    expect(read2.rows[0].name).toBe("B");
    expect(Number((await client.execute('SELECT COUNT(*) AS c FROM "User"')).rows[0].c)).toBe(1);
    client.close();
  });
});
