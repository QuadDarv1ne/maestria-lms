#!/usr/bin/env node
// Dual-database status: reports which engines are configured (PostgreSQL via
// DATABASE_URL, Turso via TURSO_DATABASE_URL) and whether sync between them
// is active, then probes reachability of both.
//
// Usage: npm run db:dual:status
// Exit code 0 when every configured engine is reachable, 1 otherwise.

import process from "node:process";
import { createJiti } from "jiti";

// The runtime modules are TypeScript with @/ path aliases; jiti resolves them
// with an explicit alias map (same mapping as vitest.config.ts).
const jitiLoader = createJiti(import.meta.url, {
  alias: { "@": new URL("../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") },
});
const { resolveDualDbConfig } = await jitiLoader.import("../src/lib/dual-db.ts");

function maskUrl(url) {
  if (!url) return null;
  return url.replace(/\/\/([^:/@]+):([^@]+)@/, "//$1:***@");
}

async function probe(url, kind, authToken) {
  try {
    if (kind === "turso") {
      const { createClient } = await import("@libsql/client");
      const client = createClient({ url, authToken });
      await client.execute("SELECT 1");
      client.close();
      return { reachable: true };
    }
    const { Client } = await import("pg");
    const client = new Client({ connectionString: url });
    await client.connect();
    await client.query("SELECT 1");
    await client.end();
    return { reachable: true };
  } catch (error) {
    return { reachable: false, error: error.message };
  }
}

async function main() {
  const config = resolveDualDbConfig({
    tursoUrl: process.env.TURSO_DATABASE_URL,
    tursoAuthToken: process.env.TURSO_AUTH_TOKEN,
    databaseUrl: process.env.DATABASE_URL,
  });

  console.log("════════════════════════════════════════════════");
  console.log(" Dual-database mode (PostgreSQL + Turso)");
  console.log("════════════════════════════════════════════════");
  console.log(` postgres: ${config.postgresUrl ? maskUrl(config.postgresUrl) : "not configured"}`);
  console.log(` turso:    ${config.tursoUrl ? maskUrl(config.tursoUrl) : "not configured"}`);
  console.log(` primary:  ${config.postgresUrl || config.tursoUrl ? config.primary : "—"}`);
  console.log(` sync:     ${config.syncEnabled ? "ENABLED (bidirectional, timestamp-based)" : "disabled"}`);

  if (!config.syncEnabled) {
    console.log("");
    console.log(" Enable by setting both DATABASE_URL (postgresql://…) and");
    console.log(" TURSO_DATABASE_URL (libsql://…). Admin trigger:");
    console.log('   POST /api/admin/db-sync   { "tables": ["User", ...] }');
    process.exit(0);
  }

  const [pg, turso] = await Promise.all([
    probe(config.postgresUrl, "postgres"),
    probe(config.tursoUrl, "turso", config.tursoAuthToken),
  ]);
  console.log(` pg reachability:    ${pg.reachable ? "OK" : "FAIL " + (pg.error || "")}`);
  console.log(` turso reachability: ${turso.reachable ? "OK" : "FAIL " + (turso.error || "")}`);
  process.exit(pg.reachable && turso.reachable ? 0 : 1);
}

main().catch((error) => {
  console.error("[dual-db] probe failed:", error.message);
  process.exit(1);
});
