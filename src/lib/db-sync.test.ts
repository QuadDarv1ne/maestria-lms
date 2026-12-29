import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SYNC_TABLES, EXCLUDED_TABLES } from "@/lib/db-sync";

/**
 * The sync registry hard-codes column lists per table. A Prisma schema change
 * that adds a column would otherwise silently stop replicating it — this test
 * fails the build until the registry is updated, mirroring the
 * db-provider-parity contract between runtime and CLI.
 */
function parseSqliteSchema(): Map<string, string[]> {
  const sql = readFileSync(
    join(process.cwd(), "prisma", "turso", "schema.sqlite.sql"),
    "utf8",
  );
  const tables = new Map<string, string[]>();
  for (const match of sql.matchAll(/CREATE TABLE "([^"]+)" \(([\s\S]*?)\);/g)) {
    const [, name, body] = match;
    // FK definitions inside the body reference other tables ("User", etc.);
    // real column lines start with a quoted identifier followed by a type.
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const col = line.trim().match(/^"([^"]+)"\s+[A-Z]/);
      if (col) columns.push(col[1]);
    }
    tables.set(name, columns);
  }
  return tables;
}

describe("db-sync table registry", () => {
  const schema = parseSqliteSchema();

  it("covers every sqlite schema table except volatile ones", () => {
    const schemaTables = [...schema.keys()].filter((t) => !EXCLUDED_TABLES.has(t));
    const registryTables = SYNC_TABLES.map((t) => t.name).sort();
    expect(registryTables).toEqual(schemaTables.sort());
  });

  it("excludes single-use auth handshake tables", () => {
    expect(EXCLUDED_TABLES.has("Session")).toBe(true);
    expect(EXCLUDED_TABLES.has("VerificationToken")).toBe(true);
  });

  it("lists exactly the schema columns for every synced table", () => {
    for (const table of SYNC_TABLES) {
      const schemaColumns = schema.get(table.name) ?? [];
      expect([...table.columns].sort(), `columns of ${table.name}`).toEqual(
        schemaColumns.sort(),
      );
    }
  });

  it("declares a version column that exists in the table columns", () => {
    for (const table of SYNC_TABLES) {
      if (table.versionColumn === null) continue; // presence-only table
      expect(
        table.columns,
        `${table.name} version column "${table.versionColumn}"`,
      ).toContain(table.versionColumn);
    }
  });
});
