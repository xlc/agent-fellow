import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"

export function hasTable(db: Database, name: string) {
  return Boolean(
    db
      .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  )
}

export function readDatabaseSnapshot<T>(
  path: string,
  read: (db: Database) => T,
) {
  using db = new Database(path, { readonly: true, strict: true })
  db.exec("PRAGMA busy_timeout = 2000")
  return db.transaction(read)(db)
}

export function openDatabase(
  path: string,
  migrationsFolder: string,
  validate: (native: Database, tables: Set<string>) => void,
) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const native = new Database(path, { strict: true })
  try {
    // Check the same handle we will migrate, before writing any PRAGMAs.
    const tables = new Set(
      native
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((row) => row.name),
    )
    const hasJournal = tables.delete("__drizzle_migrations")
    if (tables.size > 0) {
      validate(native, tables)
      if (!hasJournal)
        throw new Error("Existing database has no migration journal")
    } else if (
      hasJournal &&
      native.query("SELECT 1 FROM __drizzle_migrations LIMIT 1").get()
    ) {
      throw new Error("Migration journal refers to missing database tables")
    }
    const mode = native
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL")
      .get()
    if (path !== ":memory:" && mode?.journal_mode !== "wal") {
      throw new Error("SQLite database requires WAL mode")
    }
    native.run("PRAGMA synchronous = FULL")
    native.run("PRAGMA foreign_keys = ON")
    const db = drizzle({ client: native })
    migrate(db, { migrationsFolder })
    const close = () => native.close()
    return { native, db, close, [Symbol.dispose]: close }
  } catch (error) {
    native.close()
    throw error
  }
}

export type DatabaseConnection = ReturnType<typeof openDatabase>
