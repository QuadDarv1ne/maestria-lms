import { PrismaClient, Prisma } from "@/generated/prisma/client";
import { env } from "@/lib/env";
import {
  resolveDatabaseProvider,
  describeUnrunnableProvider,
  type DatabaseProvider,
} from "@/lib/db-provider";
import {
  isLibsqlDatabaseUrl,
  resolvePrimaryDatabaseUrl,
} from "@/lib/database-connection";
import { ensureAutoSyncStarted } from "@/lib/db-sync-auto";
import type { SqlDriverAdapterFactory } from "@prisma/driver-adapter-utils";
import { types as nodeTypes } from "node:util";
import path from "node:path";
import { isManagedServerlessHost } from "@/lib/managed-serverless-host";

export type { DatabaseProvider };

/**
 * Normalize a Prisma database URL to a path suitable for better-sqlite3.
 * Prisma uses "file:./path" or "file:../path" format, but better-sqlite3
 * needs an absolute filesystem path.
 */
function normalizeSqliteUrl(url: string): string {
  // Remove the "file:" prefix used by Prisma
  const filePath = url.replace(/^file:/, "");

  // If it's an absolute path, return as-is
  if (path.isAbsolute(filePath)) {
    return filePath;
  }

  // Resolve relative path against the current working directory
  // This ensures the path is correct regardless of where the container runs from
  //
  // The path is environment-driven, so the bundler cannot bound it statically
  // and would otherwise trace the entire project into the server output. The
  // opt-out below is the suppression recommended by Turbopack for this call.
  return path.resolve(/* turbopackIgnore: true */ process.cwd(), filePath);
}

/**
 * Get the current database provider from environment variables.
 *
 * The connection URL wins over DATABASE_PROVIDER, mirroring the Prisma CLI
 * wrapper in scripts/prisma-auto.js ("a URL always wins"): migrations run
 * against the engine named in DATABASE_URL, so the client must target the same
 * engine.
 *
 * This previously read env.databaseProvider, which falls back to "sqlite".
 * Because "sqlite" is itself a valid provider, the URL auto-detection below it
 * was dead code: the production runner exports no DATABASE_PROVIDER and ships
 * no SQLite driver, so the client selected the SQLite adapter and every query
 * failed immediately.
 */
export function getDatabaseProvider(): DatabaseProvider {
  return resolveDatabaseProvider({
    url: resolvePrimaryDatabaseUrl(),
    declared: process.env.DATABASE_PROVIDER,
  }).provider;
}

/**
 * Load an adapter package, turning a missing optional dependency into an
 * actionable message.
 *
 * SQLite is an optionalDependency and the production image installs with
 * `npm ci --omit=dev --no-optional`, so pointing DATABASE_URL at a file: URL in
 * a container fails with a bare "Cannot find module" that says nothing about
 * the cause or the fix.
 */
async function loadAdapter<T>(
  packageName: string,
  provider: DatabaseProvider,
  loader: () => Promise<T>,
): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw new Error(
        `Database provider "${provider}" needs the "${packageName}" package, which is not ` +
          `installed in this build. It is an optionalDependency, and the production image ` +
          `installs without optional dependencies. Install it (npm install ${packageName}) ` +
          `or point DATABASE_URL at PostgreSQL.`,
      );
    }
    throw error;
  }
}

/**
 * Turso (libSQL over HTTP) adapter for serverless deployments.
 *
 * Vercel/Netlify functions cannot write to a local SQLite file, so when
 * TURSO_DATABASE_URL is set the client targets the remote libSQL database via
 * @prisma/adapter-libsql. DATABASE_URL is not required in this mode — the Turso
 * URL fully replaces it (same rule as migrations: one source of truth).
 */
async function createTursoAdapter(url: string, authToken?: string) {
  const { PrismaLibSql } = await loadAdapter(
    "@prisma/adapter-libsql",
    "sqlite",
    () => import("@prisma/adapter-libsql"),
  );
  // The libsql adapter ships its own bundled @prisma/driver-adapter-utils types;
  // a newer local copy is structurally incompatible, so cast through unknown
  // (same approach star-courier-rpg uses with pinned adapter versions).
  return new PrismaLibSql({ url, authToken }) as unknown as SqlDriverAdapterFactory;
}

/**
 * Create the appropriate Prisma driver adapter based on the database provider.
 * Prisma 7 requires driver adapters for all providers.
 * Uses dynamic imports to avoid loading unnecessary native modules.
 */
async function createAdapter(provider: DatabaseProvider, url: string) {
  switch (provider) {
    case "sqlite": {
      const { PrismaBetterSqlite3 } = await loadAdapter(
        "@prisma/adapter-better-sqlite3",
        provider,
        () => import("@prisma/adapter-better-sqlite3"),
      );
      // Normalize Prisma's "file:./path" format to an absolute filesystem path
      // that better-sqlite3 can properly resolve in the container
      const sqlitePath = normalizeSqliteUrl(url);
      return new PrismaBetterSqlite3({ url: sqlitePath });
    }
    case "postgresql": {
      const { PrismaPg } = await loadAdapter("@prisma/adapter-pg", provider, () =>
        import("@prisma/adapter-pg"),
      );
      // TLS: previously hardcoded `ssl: false`, which broke managed PostgreSQL
      // that requires TLS and also masked an explicit `sslmode` in the URL.
      // Default is now to let the connection string decide; DATABASE_SSL=true
      // opts into TLS without certificate verification (self-signed chains of
      // managed providers).
      const ssl =
        process.env.DATABASE_SSL === "true"
          ? { rejectUnauthorized: false }
          : undefined;
      return new PrismaPg({
        connectionString: url,
        ...(ssl ? { ssl } : {}),
      });
    }
    default: {
      // Fail with the reason and the fix instead of a bare "Unsupported": the
      // tooling can resolve a MySQL or MongoDB URL, so the operator has to learn
      // here whether the gap is one package or a rewrite of the data layer.
      throw new Error(describeUnrunnableProvider(provider));
    }
  }
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

let prismaClient: PrismaClient | undefined;
// Single in-flight initialisation: concurrent first calls must not each build
// their own adapter/client, otherwise the loser is leaked and never closed.
let clientPromise: Promise<PrismaClient> | undefined;

function assertRunnableOnServerless(provider: DatabaseProvider, databaseUrl: string): void {
  if (!isManagedServerlessHost()) return;
  if (isLibsqlDatabaseUrl(databaseUrl)) return;
  if (provider === "postgresql") return;
  if (provider === "sqlite" && databaseUrl.startsWith("file:")) {
    throw new Error(
      "SQLite file databases cannot run on Vercel or Netlify. Set TURSO_DATABASE_URL and " +
        "TURSO_AUTH_TOKEN (see .env.example) or point DATABASE_URL at PostgreSQL.",
    );
  }
}

async function createPrismaClient(): Promise<PrismaClient> {
  // Turso mode: TURSO_DATABASE_URL or libsql:// DATABASE_URL → remote libSQL over HTTP.
  const primaryUrl = resolvePrimaryDatabaseUrl();
  const tursoUrl =
    primaryUrl && isLibsqlDatabaseUrl(primaryUrl) ? primaryUrl : undefined;
  let provider: DatabaseProvider;
  let databaseUrl: string;
  let adapter: SqlDriverAdapterFactory;

  if (tursoUrl) {
    provider = "sqlite";
    databaseUrl = tursoUrl;
    adapter = await createTursoAdapter(
      tursoUrl,
      process.env.TURSO_AUTH_TOKEN,
    );
  } else {
    provider = getDatabaseProvider();
    databaseUrl = env.databaseUrl;
    assertRunnableOnServerless(provider, databaseUrl);
    adapter = await createAdapter(provider, databaseUrl);
  }

  const client = new PrismaClient({
    adapter,
    log: env.isDevelopment ? ["query"] : ["error"],
  });

  prismaClient = client;
  // Cache the client globally in every environment so that other module
  // instances reuse it. Guarding this with `!env.isProduction` was a defect:
  // in production builds nothing ever populated the cache. Model member
  // access no longer depends on this cache — see the lazy resolution below.
  globalForPrisma.prisma = client;

  return client;
}

async function getPrismaClient(): Promise<PrismaClient> {
  if (prismaClient) return prismaClient;
  const cached = globalForPrisma.prisma;
  // Never reuse the lazy proxy itself as a client (would recurse infinitely).
  if (cached && !nodeTypes.isProxy(cached)) {
    prismaClient = cached;
    return prismaClient;
  }

  // First database touch in dual-db mode also starts the background
  // PostgreSQL <-> Turso synchronisation loop (no-op unless both engines
  // are configured; build/test processes never enable it).
  if (process.env.NEXT_PHASE !== "phase-production-build") {
    try {
      ensureAutoSyncStarted();
    } catch {
      /* configuration probing must never break client creation */
    }
  }

  clientPromise ??= createPrismaClient().catch((error: unknown) => {
    // Let a later call retry after a failed initialisation.
    clientPromise = undefined;
    throw error;
  });

  return clientPromise;
}

// env.validate() is called from src/proxy.ts (middleware) which is always loaded.
// Keeping it here as a safety net for direct Prisma usage without middleware.

export const db = new Proxy({} as PrismaClient, {
  get: (_target, prop) => {
    // For non-function properties, return immediately
    // For functions, we need to handle async adapter creation

    // Return a proxy that handles async client initialization
    return new Proxy(() => {}, {
      apply: async (target, thisArg, argumentsList) => {
        const client = await getPrismaClient();
        const value = Reflect.get(client, prop, client);
        if (typeof value === "function") {
          return value.apply(client, argumentsList);
        }
        return value;
      },
      get: (_target2, prop2) => {
        // Member access is resolved lazily against the real client: the adapter
        // is created asynchronously, so the client may not exist yet when
        // `db.<model>.<method>` is evaluated. Returning a function that awaits
        // getPrismaClient() keeps model calls independent of initialisation order.
        return (...args: unknown[]) =>
          getPrismaClient().then((client) => {
            const target = Reflect.get(client, prop, client);
            const value =
              target === null || target === undefined
                ? undefined
                : Reflect.get(target, prop2, target);
            if (typeof value !== "function") {
              throw new TypeError(
                `db.${String(prop)}.${String(prop2)} is not a function`,
              );
            }
            return value.apply(target, args);
          });
      },
    }) as unknown;
  },
}) as PrismaClient;

export { Prisma };
