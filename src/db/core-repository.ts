import { Database } from "bun:sqlite"
import { fileURLToPath } from "node:url"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { openDatabase } from "./connection.ts"

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle/core/", import.meta.url),
)
const coreTables = ["observations", "incidents", "actions", "attempts"]

function validateExisting(native: Database) {
  const tables = native
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
  if (tables.length === 0) return
  const names = new Set(tables.map((row) => row.name))
  if (
    !coreTables.every((name) => names.has(name)) ||
    !names.has("__drizzle_migrations")
  ) {
    throw new Error("Existing database is not a migrated core database")
  }
}

export function openCoreDatabase(path: string) {
  if (path !== ":memory:" && Bun.file(path).size > 0) {
    using existing = new Database(path, { readonly: true })
    validateExisting(existing)
  }
  const connection = openDatabase(path)
  try {
    validateExisting(connection.native)
    migrate(connection.db, { migrationsFolder })
    return connection
  } catch (error) {
    connection.close()
    throw error
  }
}
