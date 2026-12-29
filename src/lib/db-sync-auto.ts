/**
 * Automatic background synchronisation for dual-database mode.
 *
 * When both engines are configured (see src/lib/dual-db.ts), a single
 * background loop per process periodically reconciles PostgreSQL and Turso.
 * The loop is intentionally conservative:
 *
 * - starts lazily on the first request that touches the database (no timers
 *   in build workers or test processes);
 * - never overlaps with itself (interval is measured between run ends);
 * - one missed run is a warning, not an outage: the next one catches up,
 *   because the sync is timestamp-incremental;
 * - silenced entirely when DUAL_DB_SYNC_DISABLED=true.
 *
 * Interval comes from DUAL_DB_SYNC_INTERVAL_SECONDS (default 300, min 60).
 */

import { log } from "@/lib/logger";
import { getDualDbConfig } from "@/lib/dual-db";
import { runSync, closeSyncClients, type SyncRunResult } from "@/lib/db-sync";

const DEFAULT_INTERVAL_SECONDS = 300;
const MIN_INTERVAL_SECONDS = 60;

export function resolveSyncIntervalSeconds(raw: string | undefined | null): number {
  const parsed = Number.parseInt(raw?.trim() ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_INTERVAL_SECONDS;
  return Math.max(parsed, MIN_INTERVAL_SECONDS);
}

// Process-wide singleton across HMR / multiple module instances.
const globalForSync = globalThis as unknown as {
  dualDbSyncTimer: ReturnType<typeof setTimeout> | null;
  dualDbSyncRunning: boolean;
  dualDbSyncLastRun: SyncRunResult | null;
};

function clearExistingTimer(): void {
  if (globalForSync.dualDbSyncTimer) {
    clearTimeout(globalForSync.dualDbSyncTimer);
    globalForSync.dualDbSyncTimer = null;
  }
}

function scheduleNext(intervalSeconds: number): void {
  clearExistingTimer();
  globalForSync.dualDbSyncTimer = setTimeout(
    () => {
      void runSyncLoop(intervalSeconds);
    },
    intervalSeconds * 1000,
  );
  // Never keep the process alive for the timer's sake.
  globalForSync.dualDbSyncTimer.unref?.();
}

async function runSyncLoop(intervalSeconds: number): Promise<void> {
  if (globalForSync.dualDbSyncRunning) {
    scheduleNext(intervalSeconds);
    return;
  }
  globalForSync.dualDbSyncRunning = true;
  try {
    const result = await runSync();
    globalForSync.dualDbSyncLastRun = result;
    if (result.ok) {
      log.info("db-sync: automatic pass finished", {
        toTurso: result.totalToTurso,
        toPostgres: result.totalToPostgres,
        durationMs: result.durationMs,
      });
    } else {
      const failed = result.tables.filter((t) => t.error).map((t) => t.table);
      log.warn("db-sync: automatic pass finished with failures", { failed });
    }
  } catch (error) {
    // Config can disappear between runs (env rotation) — log and keep trying.
    log.warn("db-sync: automatic pass failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    globalForSync.dualDbSyncRunning = false;
    await closeSyncClients().catch(() => undefined);
    if (!isSyncDisabled()) {
      scheduleNext(intervalSeconds);
    }
  }
}

function isSyncDisabled(): boolean {
  return process.env.DUAL_DB_SYNC_DISABLED === "true";
}

/**
 * Ensure the background loop is started. Safe to call on every request:
 * the timer is created once per process and re-created only after a run.
 */
export function ensureAutoSyncStarted(): void {
  const config = getDualDbConfig();
  if (!config.syncEnabled) return;
  if (isSyncDisabled()) return;
  if (globalForSync.dualDbSyncTimer || globalForSync.dualDbSyncRunning) return;

  const intervalSeconds = resolveSyncIntervalSeconds(
    process.env.DUAL_DB_SYNC_INTERVAL_SECONDS,
  );
  log.info("db-sync: automatic synchronisation started", { intervalSeconds });
  scheduleNext(intervalSeconds);
}

/** Last finished automatic run (for the admin status endpoint). */
export function getLastAutoSyncRun(): SyncRunResult | null {
  return globalForSync.dualDbSyncLastRun;
}
