import { NextRequest, NextResponse } from "next/server";
import { getAuthSession, requireAdmin, adminErrorResponse } from "@/lib/auth";
import { handleApiError } from "@/lib/api-errors";
import { rateLimit } from "@/lib/rate-limit";
import { log } from "@/lib/logger";
import { getDualDbConfig } from "@/lib/dual-db";
import {
  runSync,
  probeDualDb,
  SYNC_TABLES,
  closeSyncClients,
  type SyncRunResult,
} from "@/lib/db-sync";
import { getLastAutoSyncRun } from "@/lib/db-sync-auto";

export const runtime = "nodejs";
// Sync walks every table on both engines — well past the default function
// budget on serverless hosts.
export const maxDuration = 300;

const checkRateLimit = rateLimit("adminDbSync", {
  windowMs: 60_000,
  maxRequests: 4,
});

// One sync at a time, process-wide: two overlapping runs would upsert the
// same rows twice and double the round-trips.
let inFlight: Promise<SyncRunResult> | null = null;

/** GET: dual-db configuration and per-engine reachability. */
export async function GET(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAdmin(session)) return adminErrorResponse();

    const config = getDualDbConfig();
    const status = config.syncEnabled ? await probeDualDb(config) : null;

    return NextResponse.json(
      {
        mode: config.syncEnabled ? "dual" : "single",
        primary: config.primary,
        secondary: config.syncEnabled ? config.secondary : null,
        engines: {
          postgres: { configured: Boolean(config.postgresUrl) },
          turso: { configured: Boolean(config.tursoUrl) },
        },
        status,
        syncTables: SYNC_TABLES.map((t) => ({ name: t.name, versionColumn: t.versionColumn })),
        lastAutoRun: getLastAutoSyncRun(),
        inFlight: Boolean(inFlight),
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    return handleApiError(error, { route: "admin/db-sync GET" });
  }
}

/**
 * POST: run one bidirectional sync pass.
 * Body: { tables?: string[], rowsPerBatch?: number }
 * `tables` limits the pass (admin rerun after a partial failure).
 */
export async function POST(request: NextRequest) {
  const blocked = checkRateLimit(request);
  if (blocked) return blocked;
  try {
    const session = await getAuthSession();
    if (!requireAdmin(session)) return adminErrorResponse();

    const config = getDualDbConfig();
    if (!config.syncEnabled) {
      return NextResponse.json(
        {
          error:
            "Dual-database mode is not configured. Set both DATABASE_URL (postgresql://…) " +
            "and TURSO_DATABASE_URL (libsql://…).",
        },
        { status: 400 },
      );
    }

    const body = await request.json().catch(() => ({}));
    const requestedTables = Array.isArray((body as { tables?: unknown }).tables)
      ? ((body as { tables: unknown[] }).tables.filter(
          (t): t is string => typeof t === "string",
        ))
      : undefined;
    const rowsPerBatchRaw = (body as { rowsPerBatch?: unknown }).rowsPerBatch;
    const rowsPerBatch =
      typeof rowsPerBatchRaw === "number" &&
      Number.isInteger(rowsPerBatchRaw) &&
      rowsPerBatchRaw >= 1 &&
      rowsPerBatchRaw <= 5000
        ? rowsPerBatchRaw
        : undefined;

    const known = new Set(SYNC_TABLES.map((t) => t.name));
    if (requestedTables && requestedTables.some((t) => !known.has(t))) {
      return NextResponse.json(
        {
          error: "Unknown table in request",
          knownTables: [...known],
        },
        { status: 400 },
      );
    }

    if (inFlight) {
      return NextResponse.json(
        { error: "A sync run is already in progress" },
        { status: 409 },
      );
    }

    log.info("db-sync: admin-triggered run", {
      actor: session?.user?.email,
      tables: requestedTables ?? "all",
    });

    inFlight = runSync({ onlyTables: requestedTables, rowsPerBatch });
    try {
      const result = await inFlight;
      log.info("db-sync: run finished", {
        ok: result.ok,
        toTurso: result.totalToTurso,
        toPostgres: result.totalToPostgres,
        durationMs: result.durationMs,
      });
      return NextResponse.json(result, { status: result.ok ? 200 : 207 });
    } finally {
      inFlight = null;
      // Release both engines between admin runs; the next run reconnects.
      await closeSyncClients().catch(() => undefined);
    }
  } catch (error: unknown) {
    inFlight = null;
    return handleApiError(error, { route: "admin/db-sync POST" });
  }
}
