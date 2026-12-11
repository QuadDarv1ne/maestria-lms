/**
 * Primary database URL for runtime and health checks.
 * Turso (libSQL) uses TURSO_DATABASE_URL; DATABASE_URL may also be a libsql:// URL.
 */
export function resolvePrimaryDatabaseUrl(): string | undefined {
  const turso = process.env.TURSO_DATABASE_URL?.trim();
  if (turso) return turso;
  const url = process.env.DATABASE_URL?.trim();
  return url || undefined;
}

export function isLibsqlDatabaseUrl(url: string): boolean {
  return url.trim().toLowerCase().startsWith("libsql:");
}

export function usesTursoConnection(): boolean {
  const url = resolvePrimaryDatabaseUrl();
  return Boolean(url && isLibsqlDatabaseUrl(url));
}