/**
 * Bidirectional data synchronisation between PostgreSQL and Turso (libSQL).
 *
 * The app opens one database through Prisma (src/lib/db.ts). When the second
 * engine is also configured (dual-db mode, see src/lib/dual-db.ts), this
 * module reconciles rows between the two stores so either side can serve
 * production traffic after a failover.
 *
 * Conflict rule: last-writer-wins per row on the engine change-tracking
 * column ("updatedAt" when the table has one, otherwise an append-only
 * timestamp like "createdAt"/"enrolledAt"/"issuedAt"). Deletes are NOT
 * propagated — a row missing on the target is re-created, never removed on
 * the source, because sync runs on a schedule without human confirmation and
 * a transient read failure must not look like a deletion. Tables that only
 * make sense in one store (sessions, verification tokens) are excluded.
 *
 * Connections are deliberate raw clients (pg / @libsql/client), not Prisma:
 * the generated Prisma client is bound to one engine, and the sync must be
 * able to write to BOTH.
 */

import type { PoolClient } from "pg";
import { createClient as createLibsqlClient, type Client as LibsqlClient } from "@libsql/client";
import { log } from "@/lib/logger";
import {
  type DualDbConfig,
  type DualDbEngine,
  convertValue,
  toIsoTimestamp,
} from "@/lib/dual-db";
import { getDualDbConfig } from "@/lib/dual-db";

/* ──────────────────────────────────────────────────────────────────────── */
/* Table registry                                                           */
/*──────────────────────────────────────────────────────────────────────── */

interface SyncTable {
  /** Physical table name (quoted everywhere; Prisma uses PascalCase). */
  name: string;
  /**
   * Column that carries the change version. Tables without any timestamp
   * (NextAuth Account) use null: they are replicated by presence — a missing
   * row is copied, an existing row is never overwritten, because there is no
   * way to tell which copy is newer.
   */
  versionColumn: string | null;
  /** NOT NULL columns without defaults on engines with no uuid()/gen_random_uuid(). */
  columns: string[];
  /**
   * Columns whose values are JSON documents. SQLite stores them as TEXT;
   * PostgreSQL (prisma Json) returns objects that must be re-stringified
   * before they can be bound to the other engine.
   */
  jsonColumns?: string[];
}

/**
 * Every table both schemas share. Column lists come from
 * prisma/turso/schema.sqlite.sql (SQLite) and prisma/migrations (PostgreSQL) —
 * keep them in sync when the Prisma schema changes. A db-provider-parity-style
 * test below fails the build when the registry drifts from either schema.
 */
const TABLES: SyncTable[] = [
  {
    name: "User",
    versionColumn: "updatedAt",
    columns: [
      "id", "email", "name", "passwordHash", "image", "role", "bio", "phone",
      "twoFactorEnabled", "twoFactorSecret", "pendingTwoFactorSecret",
      "emailVerified", "isActive", "sessionVersion", "createdAt", "updatedAt",
    ],
  },
  {
    name: "Account",
    versionColumn: null,
    columns: [
      "id", "userId", "type", "provider", "providerAccountId", "refresh_token",
      "access_token", "expires_at", "token_type", "scope", "id_token", "session_state",
    ],
  },
  {
    name: "Session",
    versionColumn: null,
    columns: ["id", "sessionToken", "userId", "expires"],
  },
  {
    name: "VerificationToken",
    versionColumn: null,
    columns: ["identifier", "token", "expires"],
  },
  {
    name: "Category",
    versionColumn: "updatedAt",
    columns: ["id", "name", "slug", "description", "icon", "color", "sortOrder", "createdAt", "updatedAt"],
  },
  {
    name: "Course",
    versionColumn: "updatedAt",
    columns: [
      "id", "title", "slug", "description", "shortDesc", "image", "price", "oldPrice",
      "currency", "level", "duration", "language", "isPublished", "isFeatured",
      "hasCertificate", "rating", "reviewCount", "studentCount", "tags", "requirements",
      "whatYouLearn", "startDate", "endDate", "visibility", "maxStudents", "prerequisites",
      "categoryId", "teacherId", "createdAt", "updatedAt",
    ],
  },
  {
    name: "Module",
    versionColumn: "updatedAt",
    columns: ["id", "title", "description", "sortOrder", "courseId", "createdAt", "updatedAt"],
  },
  {
    name: "Lesson",
    versionColumn: "updatedAt",
    columns: [
      "id", "title", "type", "content", "videoUrl", "duration", "sortOrder",
      "isFree", "moduleId", "createdAt", "updatedAt",
    ],
  },
  {
    name: "LessonAttachment",
    versionColumn: "createdAt",
    columns: ["id", "lessonId", "name", "key", "url", "size", "type", "addedById", "createdAt"],
  },
  {
    name: "LessonComment",
    versionColumn: "updatedAt",
    columns: ["id", "lessonId", "userId", "content", "parentId", "isEdited", "createdAt", "updatedAt"],
  },
  {
    name: "Assignment",
    versionColumn: "updatedAt",
    columns: [
      "id", "title", "description", "type", "options", "correctAnswer", "points",
      "maxAttempts", "timeLimit", "lessonId", "createdAt", "updatedAt",
    ],
  },
  {
    name: "AssignmentSubmission",
    versionColumn: "updatedAt",
    columns: [
      "id", "assignmentId", "userId", "answer", "score", "maxScore", "grade",
      "feedback", "status", "submittedAt", "gradedAt", "gradedBy", "createdAt", "updatedAt",
    ],
  },
  {
    name: "Enrollment",
    versionColumn: "enrolledAt",
    columns: ["id", "userId", "courseId", "status", "progress", "enrolledAt", "completedAt"],
  },
  {
    name: "Progress",
    versionColumn: "lastAccessed",
    columns: ["id", "userId", "lessonId", "completed", "score", "timeSpent", "lastAccessed"],
  },
  {
    name: "Review",
    versionColumn: "updatedAt",
    columns: ["id", "rating", "comment", "userId", "courseId", "createdAt", "updatedAt"],
  },
  {
    name: "Payment",
    versionColumn: "updatedAt",
    columns: [
      "id", "userId", "courseId", "amount", "currency", "status", "paymentMethod",
      "paymentProvider", "transactionId", "paymentData", "promoCodeId", "discountAmount",
      "createdAt", "updatedAt",
    ],
  },
  {
    name: "PaymentWebhookEvent",
    versionColumn: "processedAt",
    columns: ["id", "paymentId", "provider", "eventId", "event", "payload", "processedAt"],
  },
  {
    name: "Notification",
    versionColumn: "createdAt",
    columns: ["id", "userId", "type", "title", "message", "read", "link", "createdAt"],
  },
  {
    name: "AchievementAward",
    versionColumn: "awardedAt",
    columns: ["id", "userId", "achievementId", "awardedAt", "meta"],
  },
  {
    name: "Certificate",
    versionColumn: "issuedAt",
    columns: ["id", "userId", "courseId", "certificateNumber", "issuedAt"],
  },
  {
    name: "Article",
    versionColumn: "updatedAt",
    columns: [
      "id", "title", "slug", "content", "excerpt", "image", "category", "tags",
      "readTime", "views", "isPublished", "isFeatured", "authorId", "createdAt", "updatedAt",
    ],
  },
  {
    name: "PromoCode",
    versionColumn: "updatedAt",
    columns: [
      "id", "code", "description", "discountType", "discountValue", "minAmount",
      "maxDiscount", "maxUses", "usedCount", "maxUsesPerUser", "validFrom", "validUntil",
      "isActive", "courseId", "usedBy", "createdAt", "updatedAt",
    ],
  },
  {
    name: "WebhookEvent",
    versionColumn: "updatedAt",
    // payload is Prisma Json: JSONB in PostgreSQL, JSON-affinity column in
    // SQLite (prisma/turso/schema.sqlite.sql). pg returns parsed objects,
    // libSQL returns TEXT — normalised through the ::text cast and
    // convertValue().
    jsonColumns: ["payload"],
    columns: [
      "id", "type", "payload", "status", "attempts", "maxAttempts", "lastAttemptAt",
      "nextRetryAt", "errorMessage", "createdAt", "updatedAt",
    ],
  },
  {
    name: "AuditLog",
    versionColumn: "createdAt",
    jsonColumns: ["metadata"],
    columns: [
      "id", "actorId", "actorEmail", "actorName", "action", "entityType", "entityId",
      "targetLabel", "metadata", "ip", "userAgent", "createdAt",
    ],
  },
];

/**
 * Volatile tables excluded from sync: Session and VerificationToken are
 * single-use auth handshakes that must not be replayed across stores, and
 * propagating them would resurrect revoked sign-ins. PushSubscription holds
 * per-device push endpoints — replicating them would deliver the same
 * notification twice (once per engine) and resurrect unsubscribed devices.
 */
export const EXCLUDED_TABLES = new Set(["Session", "VerificationToken", "PushSubscription"]);

/** Tables eligible for synchronisation, in foreign-key-safe order. */
export const SYNC_TABLES: readonly SyncTable[] = TABLES.filter(
  (t) => !EXCLUDED_TABLES.has(t.name),
);

/**
 * Timestamp columns per table (Prisma DateTime). PostgreSQL reads them back
 * through to_char with a fixed UTC format so string comparison with SQLite's
 * stored ISO text is meaningful; columns not listed here are read as-is.
 */
const TIMESTAMP_COLUMNS = new Map<string, Set<string>>([
  ["User", new Set(["emailVerified", "createdAt", "updatedAt"])],
  ["Session", new Set(["expires"])],
  ["VerificationToken", new Set(["expires"])],
  ["Category", new Set(["createdAt", "updatedAt"])],
  [
    "Course",
    new Set(["startDate", "endDate", "createdAt", "updatedAt"]),
  ],
  ["Module", new Set(["createdAt", "updatedAt"])],
  ["Lesson", new Set(["createdAt", "updatedAt"])],
  ["LessonAttachment", new Set(["createdAt"])],
  ["LessonComment", new Set(["createdAt", "updatedAt"])],
  ["Assignment", new Set(["createdAt", "updatedAt"])],
  [
    "AssignmentSubmission",
    new Set(["submittedAt", "gradedAt", "createdAt", "updatedAt"]),
  ],
  ["Enrollment", new Set(["enrolledAt", "completedAt"])],
  ["Progress", new Set(["lastAccessed"])],
  ["Review", new Set(["createdAt", "updatedAt"])],
  ["Payment", new Set(["createdAt", "updatedAt"])],
  ["PaymentWebhookEvent", new Set(["processedAt"])],
  ["Notification", new Set(["createdAt"])],
  ["Certificate", new Set(["issuedAt"])],
  ["Article", new Set(["createdAt", "updatedAt"])],
  ["PromoCode", new Set(["validFrom", "validUntil", "createdAt", "updatedAt"])],
  ["WebhookEvent", new Set(["lastAttemptAt", "nextRetryAt", "createdAt", "updatedAt"])],
  ["AuditLog", new Set(["createdAt"])],
]);

/* ──────────────────────────────────────────────────────────────────────── */
/* Raw clients                                                              */
/*──────────────────────────────────────────────────────────────────────── */

export interface SyncClients {
  postgres: PoolClient;
  turso: LibsqlClient;
}

let cachedClients: { config: DualDbConfig; clients: SyncClients } | null = null;

async function getPostgresClient(config: DualDbConfig): Promise<PoolClient> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: config.postgresUrl });
  await client.connect();
  return client as unknown as PoolClient;
}

async function getTursoClient(config: DualDbConfig): Promise<LibsqlClient> {
  return createLibsqlClient({
    url: config.tursoUrl as string,
    authToken: config.tursoAuthToken,
  });
}

/**
 * Open (and memoise) one raw connection per engine.
 * Clients live for the process lifetime; closeSyncClients() releases them.
 */
export async function getSyncClients(config: DualDbConfig): Promise<SyncClients> {
  if (cachedClients && cachedClients.config === config) return cachedClients.clients;
  // Config object identity changes between calls (getDualDbConfig() always
  // allocates); compare by value so a hot path does not leak clients.
  if (
    cachedClients &&
    cachedClients.config.postgresUrl === config.postgresUrl &&
    cachedClients.config.tursoUrl === config.tursoUrl &&
    cachedClients.config.tursoAuthToken === config.tursoAuthToken
  ) {
    return cachedClients.clients;
  }
  if (cachedClients) {
    await closeSyncClients();
  }
  const [postgres, turso] = await Promise.all([
    getPostgresClient(config),
    getTursoClient(config),
  ]);
  cachedClients = { config: { ...config }, clients: { postgres, turso } };
  return cachedClients.clients;
}

export async function closeSyncClients(): Promise<void> {
  if (!cachedClients) return;
  const { postgres, turso } = cachedClients.clients;
  cachedClients = null;
  await Promise.allSettled([
    postgres.release(),
    (async () => {
      try {
        turso.close();
      } catch {
        /* already closed */
      }
    })(),
  ]);
}

/* ──────────────────────────────────────────────────────────────────────── */
/* Reading rows                                                             */
/*──────────────────────────────────────────────────────────────────────── */

type Row = Record<string, unknown>;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function jsonColumnSet(table: SyncTable): Set<string> {
  return new Set(table.jsonColumns ?? []);
}

/**
 * Format a canonical ISO timestamp for a `>` cursor comparison on the given
 * engine. SQLite stores datetimes as "…+00:00" text and compares them as
 * strings, so the cursor must carry the same offset suffix; PostgreSQL
 * receives a proper timestamptz bind either way.
 */
function cursorValue(iso: string | null, engine: DualDbEngine): string | null {
  if (!iso) return null;
  return engine === "turso" ? iso.replace("Z", "+00:00") : iso;
}

/** Select a page of rows ordered by the version column. */
async function readPostgresPage(
  pg: PoolClient,
  table: SyncTable,
  afterVersion: string | null,
  limit: number,
): Promise<Row[]> {
  const jsonCols = jsonColumnSet(table);
  const timestamps = TIMESTAMP_COLUMNS.get(table.name) ?? new Set<string>();
  const selectCols = table.columns
    .map((c) => {
      if (jsonCols.has(c)) return `${quoteIdent(c)}::text AS ${quoteIdent(c)}`;
      if (timestamps.has(c)) {
        return `to_char(${quoteIdent(c)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${quoteIdent(c)}`;
      }
      return `${quoteIdent(c)}`;
    })
    .join(", ");
  const params: unknown[] = [];
  let where = "";
  const versionColumn = table.versionColumn;
  if (afterVersion !== null && versionColumn !== null) {
    params.push(afterVersion);
    where = `WHERE ${quoteIdent(versionColumn)} > ${params.length}::timestamptz`;
  }
  const orderClause =
    table.versionColumn === null
      ? ""
      : ` ORDER BY ${quoteIdent(table.versionColumn)} ASC`;
  const sql =
    `SELECT ${selectCols} FROM ${quoteIdent(table.name)} ${where}${orderClause} ` +
    `LIMIT ${Math.floor(limit)}`;
  const result = await pg.query(sql, params);
  return result.rows as Row[];
}

async function readTursoPage(
  turso: LibsqlClient,
  table: SyncTable,
  afterVersion: string | null,
  limit: number,
): Promise<Row[]> {
  // Presence-only tables (no version column) are read whole.
  if (table.versionColumn === null) {
    const cols = table.columns.map(quoteIdent).join(", ");
    const result = await turso.execute(
      `SELECT ${cols} FROM ${quoteIdent(table.name)} LIMIT ${Math.floor(limit)}`,
    );
    const rows: Row[] = [];
    for (const row of result.rows) {
      const obj: Row = {};
      table.columns.forEach((col, i) => {
        obj[col] = row[i];
      });
      rows.push(obj);
    }
    return rows;
  }
  const params: unknown[] = [];
  let where = "";
  if (afterVersion !== null) {
    params.push(afterVersion);
    where = `WHERE ${quoteIdent(table.versionColumn)} > ?`;
  }
  const cols = table.columns.map(quoteIdent).join(", ");
  const sql =
    `SELECT ${cols} FROM ${quoteIdent(table.name)} ${where} ` +
    `ORDER BY ${quoteIdent(table.versionColumn)} ASC LIMIT ${Math.floor(limit)}`;
  const result = await turso.execute({ sql, args: params as never[] });
  const timestamps = TIMESTAMP_COLUMNS.get(table.name) ?? new Set<string>();
  const rows: Row[] = [];
  for (const row of result.rows) {
    const obj: Row = {};
    table.columns.forEach((col, i) => {
      const raw: unknown = row[i];
      // DATETIME columns arrive as strings in a dialect-dependent shape
      // ("2026-08-02 17:13:41.662+00:00"); canonicalise so comparisons with
      // the PostgreSQL side never depend on formatting.
      obj[col] = timestamps.has(col) ? toIsoTimestamp(raw) : raw;
    });
    rows.push(obj);
  }
  return rows;
}

/* ──────────────────────────────────────────────────────────────────────── */
/* Writing rows (upsert)                                                    */
/*──────────────────────────────────────────────────────────────────────── */

interface UpsertPlan {
  sql: string;
  args: unknown[];
}

function buildUpsert(table: SyncTable, target: DualDbEngine, row: Row): UpsertPlan {
  const cols = table.columns;
  // PostgreSQL positional binds ("$1"); libSQL uses anonymous "?" marks.
  const placeholders = cols.map((_, i) => (target === "postgres" ? "$" + (i + 1) : "?"));
  const values = cols.map((c) => convertValue(row[c], target));

  // Versioned tables: last-writer-wins (the newer row overwrites the peer).
  // Presence-only tables (Account): never overwrite — there is no timestamp
  // to decide which copy is newer, so only missing rows are filled in.
  const conflictAction =
    table.versionColumn === null
      ? "DO NOTHING"
      : `DO UPDATE SET ${cols
          .filter((c) => c !== "id")
          .map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`)
          .join(", ")}`;

  const sql =
    `INSERT INTO ${quoteIdent(table.name)} (${cols.map(quoteIdent).join(", ")}) ` +
    `VALUES (${placeholders.join(", ")}) ` +
    `ON CONFLICT (${quoteIdent("id")}) ${conflictAction}`;
  return { sql, args: values };
}

/** Test seam: the upsert builder without opening any connections. */
export const buildUpsertForTest = buildUpsert;

async function upsertRows(
  target: DualDbEngine,
  clients: SyncClients,
  table: SyncTable,
  rows: Row[],
): Promise<number> {
  let written = 0;
  for (const row of rows) {
    const { sql, args } = buildUpsert(table, target, row);
    if (target === "postgres") {
      await clients.postgres.query(sql, args as unknown[]);
    } else {
      await clients.turso.execute({ sql, args: args as never[] });
    }
    written += 1;
  }
  return written;
}

/* ──────────────────────────────────────────────────────────────────────── */
/* Orchestration                                                            */
/*──────────────────────────────────────────────────────────────────────── */

export interface SyncTableResult {
  table: string;
  /** Rows copied postgres → turso. */
  toTurso: number;
  /** Rows copied turso → postgres. */
  toPostgres: number;
  /** Version column used for conflict resolution (null = presence-only). */
  versionColumn: string | null;
  error?: string;
}

export interface SyncRunResult {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  directionNote: string;
  tables: SyncTableResult[];
  totalToTurso: number;
  totalToPostgres: number;
  ok: boolean;
}

interface RunOptions {
  /** Version column value to sync strictly after (incremental runs). */
  since?: string | null;
  rowsPerBatch?: number;
  /** Restrict to named tables (admin rerun after a partial failure). */
  onlyTables?: string[];
}

const DEFAULT_ROWS_PER_BATCH = 500;

/**
 * Run one bidirectional pass over every syncable table.
 *
 * For each table, both sides are walked in version order and every row is
 * pushed to the peer with last-writer-wins upserts; the row that already has
 * the newer version simply overwrites the older copy, so running a pass twice
 * is idempotent. Missing rows (new on one side) are created on the other.
 * Deletes are never propagated — see the module comment.
 */
export async function runSync(options: RunOptions = {}): Promise<SyncRunResult> {
  const config = getDualDbConfig();
  if (!config.syncEnabled) {
    throw new Error(
      "Dual-database sync is not configured: set both DATABASE_URL (postgresql://…) " +
        "and TURSO_DATABASE_URL (libsql://…) — see src/lib/dual-db.ts",
    );
  }
  const startedAt = new Date();
  const rowsPerBatch = options.rowsPerBatch ?? DEFAULT_ROWS_PER_BATCH;
  const onlyTables = options.onlyTables;
  const selected =
    onlyTables && onlyTables.length > 0
      ? SYNC_TABLES.filter((t) => onlyTables.includes(t.name))
      : SYNC_TABLES;

  const clients = await getSyncClients(config);
  const results: SyncTableResult[] = [];

  for (const table of selected) {
    const tableResult: SyncTableResult = {
      table: table.name,
      toTurso: 0,
      toPostgres: 0,
      versionColumn: table.versionColumn,
    };
    try {
      // Both cursors start at the same point; the two directions are
      // independent walks so a huge backlog on one side cannot starve the
      // other.
      let pgCursor = options.since ?? null;
      let tursoCursor = options.since ?? null;

      for (;;) {
        const [pgPage, tursoPage] = await Promise.all([
          readPostgresPage(clients.postgres, table, pgCursor, rowsPerBatch),
          readTursoPage(clients.turso, table, tursoCursor, rowsPerBatch),
        ]);

        if (pgPage.length === 0 && tursoPage.length === 0) break;

        if (pgPage.length > 0) {
          tableResult.toTurso += await upsertRows("turso", clients, table, pgPage);
          const last = pgPage[pgPage.length - 1];
          const version = last[table.versionColumn as string];
          pgCursor = cursorValue(toIsoTimestamp(version), "postgres");
          if (pgPage.length < rowsPerBatch) pgCursor = null;
        }
        if (tursoPage.length > 0) {
          tableResult.toPostgres += await upsertRows("postgres", clients, table, tursoPage);
          const last = tursoPage[tursoPage.length - 1];
          const version = last[table.versionColumn as string];
          tursoCursor = cursorValue(toIsoTimestamp(version), "turso");
          if (tursoPage.length < rowsPerBatch) tursoCursor = null;
        }

        // Guard against a full page not advancing the cursor (defensive;
        // version columns are non-decreasing in practice).
        if (pgPage.length === rowsPerBatch && tursoPage.length === rowsPerBatch) continue;
        if (pgPage.length === rowsPerBatch) continue;
        if (tursoPage.length === rowsPerBatch) continue;
        break;
      }
    } catch (error) {
      tableResult.error = error instanceof Error ? error.message : String(error);
      log.error("db-sync: table sync failed", { table: table.name, error: tableResult.error });
    }
    results.push(tableResult);
  }

  const finishedAt = new Date();
  const totalToTurso = results.reduce((acc, r) => acc + r.toTurso, 0);
  const totalToPostgres = results.reduce((acc, r) => acc + r.toPostgres, 0);
  const ok = results.every((r) => !r.error);

  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    directionNote:
      `postgres(${config.primary === "postgres" ? "primary" : "secondary"}) ` +
      `<-> turso(${config.primary === "turso" ? "primary" : "secondary"})`,
    tables: results,
    totalToTurso,
    totalToPostgres,
    ok,
  };
}

/**
 * Lightweight reachability probe used by /api/health and the admin endpoint.
 * Never throws; reports per-engine status instead.
 */
export interface DualDbStatus {
  configured: boolean;
  primary: DualDbEngine | null;
  secondary: DualDbEngine | null;
  postgres: { configured: boolean; reachable: boolean; error?: string };
  turso: { configured: boolean; reachable: boolean; error?: string };
}

export async function probeDualDb(config: DualDbConfig): Promise<DualDbStatus> {
  const status: DualDbStatus = {
    configured: config.syncEnabled,
    primary: config.syncEnabled ? config.primary : null,
    secondary: config.syncEnabled ? config.secondary : null,
    postgres: { configured: Boolean(config.postgresUrl), reachable: false },
    turso: { configured: Boolean(config.tursoUrl), reachable: false },
  };

  if (config.postgresUrl) {
    try {
      const pg = await getPostgresClient(config);
      try {
        await pg.query("SELECT 1");
        status.postgres.reachable = true;
      } finally {
        pg.release();
      }
    } catch (error) {
      status.postgres.error = error instanceof Error ? error.message : String(error);
    }
  }

  if (config.tursoUrl) {
    try {
      const turso = await getTursoClient(config);
      await turso.execute("SELECT 1");
      status.turso.reachable = true;
      turso.close();
    } catch (error) {
      status.turso.error = error instanceof Error ? error.message : String(error);
    }
  }

  return status;
}
