/**
 * Dual-database mode: PostgreSQL + Turso (libSQL) side by side.
 *
 * The application opens ONE database through Prisma (see src/lib/db.ts) —
 * whichever TURSO_DATABASE_URL / DATABASE_URL points at. This module knows
 * about BOTH: when credentials for the second database are also present, the
 * two stores run as peers and data is reconciled between them by
 * src/lib/db-sync.ts (updatedAt-based, bidirectional).
 *
 * Detection rules (no new provider alphabet — both engines are already
 * recognised by db-provider.ts):
 * - turso:    TURSO_DATABASE_URL set (optionally TURSO_AUTH_TOKEN)
 * - postgres: DATABASE_URL with postgresql://|postgres://|cockroachdb:// scheme
 *
 * The "primary" database is what Prisma connects to; the "secondary" is the
 * sync peer. Sync is enabled only when both are configured AND the pair is
 * one turso + one postgres (two postgres URLs are ignored: reconciling
 * identical engines is a job for managed replication, not app code).
 */

import { isLibsqlDatabaseUrl } from "@/lib/database-connection";

export type DualDbEngine = "postgres" | "turso";

export interface DualDbConfig {
  /** PostgreSQL connection string (DATABASE_URL with a postgres scheme). */
  postgresUrl?: string;
  /** Turso libSQL URL + token. */
  tursoUrl?: string;
  tursoAuthToken?: string;
  /** Which engine the Prisma client opens. */
  primary: DualDbEngine;
  /** The sync peer. */
  secondary: DualDbEngine;
  /** Both engines configured with different URL schemes — sync possible. */
  syncEnabled: boolean;
}

function isPostgresUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith("postgresql://") ||
    lower.startsWith("postgres://") ||
    lower.startsWith("cockroachdb://") ||
    lower.startsWith("cockroach://")
  );
}

/**
 * Resolve the dual-database configuration from the environment.
 *
 * Precedence mirrors src/lib/db.ts: TURSO_DATABASE_URL wins over DATABASE_URL
 * for the Prisma connection. The other variable — when present and pointing
 * at the other engine — becomes the sync peer.
 */
export function resolveDualDbConfig(input: {
  tursoUrl?: string | null;
  tursoAuthToken?: string | null;
  databaseUrl?: string | null;
}): DualDbConfig {
  const tursoUrl = input.tursoUrl?.trim() || undefined;
  const databaseUrl = input.databaseUrl?.trim() || undefined;

  const postgresUrl = databaseUrl && isPostgresUrl(databaseUrl) ? databaseUrl : undefined;
  // DATABASE_URL is also accepted as a Turso endpoint (libsql:// scheme) —
  // resolvePrimaryDatabaseUrl already prefers TURSO_DATABASE_URL, so a libsql://
  // DATABASE_URL plays the turso role when TURSO_DATABASE_URL is absent.
  const libsqlUrl =
    tursoUrl ??
    (databaseUrl && isLibsqlDatabaseUrl(databaseUrl) ? databaseUrl : undefined);

  // Prisma's connection choice, same order as db.ts createPrismaClient().
  const primary: DualDbEngine = libsqlUrl ? "turso" : "postgres";
  const secondary: DualDbEngine = primary === "turso" ? "postgres" : "turso";

  const syncEnabled = Boolean(libsqlUrl && postgresUrl);

  return {
    postgresUrl,
    tursoUrl: libsqlUrl,
    tursoAuthToken: input.tursoAuthToken?.trim() || undefined,
    primary,
    secondary,
    syncEnabled,
  };
}

/** Read the dual-database configuration from process.env. */
export function getDualDbConfig(): DualDbConfig {
  return resolveDualDbConfig({
    tursoUrl: process.env.TURSO_DATABASE_URL,
    tursoAuthToken: process.env.TURSO_AUTH_TOKEN,
    databaseUrl: process.env.DATABASE_URL,
  });
}

/* ──────────────────────────────────────────────────────────────────────── */
/* Value conversion between engines                                         */
/*──────────────────────────────────────────────────────────────────────── */

/**
 * Normalise any timestamp representation into a canonical ISO-8601 UTC string.
 *
 * Sources differ deliberately: both adapters store/return ISO-8601 with
 * +00:00 offsets ("2026-08-02T17:13:41.662+00:00" — verified against
 * prisma/data.db), while raw SQL reads below cast PostgreSQL timestamps with
 * to_char-style formatting. Comparisons must not depend on those cosmetic
 * differences, so every timestamp goes through here before being compared or
 * written.
 */
export function toIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === "number") {
    date = new Date(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // SQLite-friendly "YYYY-MM-DD HH:MM:SS[.sss]+00:00" — Date parses it in
    // Node, but normalise the space separator first for safety.
    date = new Date(trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T"));
  } else {
    return null;
  }
  const time = date.getTime();
  return Number.isNaN(time) ? null : date.toISOString();
}

/** Compare two canonical timestamps; missing values sort as oldest. */
export function compareTimestamps(a: string | null, b: string | null): number {
  const ta = a ? Date.parse(a) : null;
  const tb = b ? Date.parse(b) : null;
  if (ta === null && tb === null) return 0;
  if (ta === null) return -1;
  if (tb === null) return 1;
  return ta - tb;
}

/**
 * Convert a value coming from one engine into a bindable value for the other.
 *
 * - Dates → canonical ISO string (both engines store TEXT/ISO fine via the
 *   adapters; raw SQL writes must match the adapter's storage format).
 * - Booleans → 0/1 for SQLite targets (libsql rejects true/false binds in
 *   INTEGER columns), kept as-is for PostgreSQL.
 * - Json values → JSON string; PG returns them parsed, SQLite stores TEXT.
 * - undefined / null → null.
 */
export function convertValue(
  value: unknown,
  target: DualDbEngine,
): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const iso = toIsoTimestamp(value);
    return iso ?? null;
  }
  if (typeof value === "boolean") {
    if (target === "turso") return value ? 1 : 0;
    return value;
  }
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object") {
    // Json payloads (pg parses json/jsonb into objects) → TEXT for SQLite,
    // JSON string is also a valid bind for pg json columns.
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}
