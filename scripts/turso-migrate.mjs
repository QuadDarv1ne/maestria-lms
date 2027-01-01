// Apply the SQLite schema to Turso (libSQL over HTTP).
//
// Prisma Migrate cannot reach Turso (no HTTP transport), and the committed
// prisma/migrations history is PostgreSQL dialect — replaying it against
// libSQL fails. This script therefore applies the SQLite DDL rendered from
// prisma/schema.prisma (prisma/turso/schema.sqlite.sql), idempotently, with
// the applied state tracked in _prisma_migrations.
//
// Usage: node scripts/turso-migrate.mjs [--dry-run]
// Env:   TURSO_DATABASE_URL, TURSO_AUTH_TOKEN.
//
// Without TURSO_DATABASE_URL the script is a no-op: platforms run the same
// build command for every environment, and local/preview builds without
// Turso vars must not fail.

import { createClient } from '@libsql/client'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SCHEMA_SQL = join(process.cwd(), 'prisma', 'turso', 'schema.sqlite.sql')
const MIGRATIONS_DIR = join(process.cwd(), 'prisma', 'turso', 'migrations')
const MIGRATION_NAME = '0_init_sqlite_schema'
const dryRun = process.argv.includes('--dry-run')

const url = process.env.TURSO_DATABASE_URL
const authToken = process.env.TURSO_AUTH_TOKEN
if (!url) {
  console.log('[turso-migrate] TURSO_DATABASE_URL is not set — skipping (local mode)')
  process.exit(0)
}
if (!existsSync(SCHEMA_SQL)) {
  console.error(`[turso-migrate] ${SCHEMA_SQL} not found — cannot apply schema`)
  process.exit(1)
}

const db = createClient({ url, authToken })

async function ensureMigrationsTable() {
  await db.execute(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id" VARCHAR(36) NOT NULL PRIMARY KEY,
    "checksum" VARCHAR(64) NOT NULL,
    "finished_at" DATETIME,
    "migration_name" VARCHAR(255) NOT NULL,
    "logs" TEXT,
    "rolled_back_at" DATETIME,
    "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied_steps_count" INTEGER NOT NULL DEFAULT 0
  )`)
}

async function isApplied(name = MIGRATION_NAME) {
  const res = await db.execute(
    `SELECT id FROM "_prisma_migrations" WHERE migration_name = ? AND rolled_back_at IS NULL`,
    [name],
  )
  return res.rows.length > 0
}

async function markApplied(name, sql, steps) {
  const crypto = await import('node:crypto')
  const checksum = crypto.createHash('sha256').update(sql).digest('hex')
  await db.execute({
    sql: `INSERT INTO "_prisma_migrations"
          (id, checksum, finished_at, migration_name, logs, applied_steps_count)
          VALUES (?, ?, CURRENT_TIMESTAMP, ?, NULL, ?)`,
    args: [crypto.randomUUID(), checksum, name, steps],
  })
}

// Prisma migration.sql statements end with ";" at end of line; "-- comment"
// lines are stripped (comments must not be sent to the DB), but a statement
// following a comment block is preserved.
function splitStatements(sql) {
  const out = []
  let current = []
  for (const raw of sql.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('--')) continue
    current.push(raw)
    if (line.endsWith(';')) {
      const stmt = current.join('\n').trim().replace(/;\s*$/, '')
      if (stmt.length > 0) out.push(stmt)
      current = []
    }
  }
  const tail = current.join('\n').trim()
  if (tail.length > 0 && !tail.startsWith('--')) out.push(tail)
  return out
}

// Apply in chunks with retries: flaky networks and gateway hiccups surface
// as bare "fetch failed"; IF NOT EXISTS DDL makes every chunk re-runnable,
// so retrying the failed chunk is always safe.
const CHUNK_SIZE = 20
const MAX_ATTEMPTS = 5
async function applyStatements(statements) {
  for (let i = 0; i < statements.length; i += CHUNK_SIZE) {
    const chunk = statements.slice(i, i + CHUNK_SIZE)
    const batch = chunk.map((s) => ({ sql: s, args: [] }))
    let applied = false
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !applied; attempt++) {
      try {
        await db.batch(batch, 'write')
        applied = true
        console.log(`[turso-migrate] ${Math.min(i + CHUNK_SIZE, statements.length)}/${statements.length} statements applied`)
      } catch (err) {
        const msg = String(err?.message ?? err)
        // SQL_INPUT_ERROR / SQL_PARSE_ERROR = real SQL problem, retrying will
        // not help (parse errors once cost 5 retries × build minutes)
        if (msg.includes('SQL_INPUT_ERROR') || msg.includes('SQL_PARSE_ERROR') || attempt === MAX_ATTEMPTS) throw err
        console.log(`[turso-migrate] chunk failed (${msg.slice(0, 60)}), retry ${attempt}/${MAX_ATTEMPTS}`)
        await new Promise((r) => setTimeout(r, 1000 * attempt))
      }
    }
  }
}

// Make DDL idempotent so a re-run (or a partial earlier application) never
// dies on "table already exists". Statements that already carry IF NOT
// EXISTS (hand-written incremental migrations) are left untouched — adding a
// second one produces invalid SQL ("CREATE TABLE IF NOT EXISTS IF NOT
// EXISTS ...").
function toIdempotentDdl(sql) {
  return sql
    .replace(/^CREATE TABLE (?!IF NOT EXISTS)/gm, 'CREATE TABLE IF NOT EXISTS ')
    .replace(/^CREATE UNIQUE INDEX (?!IF NOT EXISTS)/gm, 'CREATE UNIQUE INDEX IF NOT EXISTS ')
    .replace(/^CREATE INDEX (?!IF NOT EXISTS)/gm, 'CREATE INDEX IF NOT EXISTS ')
}

// Incremental migrations: prisma/turso/migrations/*.sql applied in name order
// after the base schema. The base schema (0_init_sqlite_schema) is applied
// once and then skipped forever, so schema changes that land after a
// database was first provisioned ship as numbered files here instead.
async function applyIncrementalMigrations() {
  if (!existsSync(MIGRATIONS_DIR)) return
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) {
    if (await isApplied(file)) continue
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
    const statements = splitStatements(toIdempotentDdl(sql))
    console.log(`[turso-migrate] applying ${file}: ${statements.length} statements`)
    if (dryRun) continue
    await applyStatements(statements)
    await markApplied(file, sql, statements.length)
  }
}

async function main() {
  const sql = readFileSync(SCHEMA_SQL, 'utf8')
  await ensureMigrationsTable()

  if (await isApplied()) {
    console.log('[turso-migrate] base schema already applied')
  } else {
    // The database may hold tables from another project (e.g. a reused Turso
    // instance with a foreign schema). Refuse to touch those — a schema swap
    // must be a deliberate manual drop, not a silent build-time accident.
    const existing = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma_%'`,
    )
    const foreign = existing.rows
      .map((r) => String(r.name))
      .filter((n) => !sql.includes(`CREATE TABLE "${n}" (`))
    if (foreign.length > 0) {
      console.error(
        `[turso-migrate] refusing to apply: database contains foreign tables ` +
          `(${foreign.join(', ')}) that are not part of prisma/turso/schema.sqlite.sql. ` +
          `Drop them manually if this database is meant to be reused.`,
      )
      process.exit(1)
    }

    // Idempotent DDL: partial applications (network failure mid-run) leave some
    // tables behind; IF NOT EXISTS lets the next run continue instead of dying
    // on "table already exists".
    const statements = splitStatements(toIdempotentDdl(sql))
    console.log(`[turso-migrate] applying ${MIGRATION_NAME}: ${statements.length} statements`)
    if (!dryRun) {
      await applyStatements(statements)
      await markApplied(MIGRATION_NAME, sql, statements.length)
    }
  }

  await applyIncrementalMigrations()
  console.log('[turso-migrate] done')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[turso-migrate] error:', err.message ?? err)
    process.exit(1)
  })
