import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { drizzle } from "drizzle-orm/bun-sqlite"

export function openDatabase(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const native = new Database(path, { strict: true })
  try {
    const mode = native
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL")
      .get()
    if (path !== ":memory:" && mode?.journal_mode !== "wal") {
      throw new Error("SQLite database requires WAL mode")
    }
    native.run("PRAGMA synchronous = FULL")
    native.run("PRAGMA foreign_keys = ON")
    return {
      native,
      db: drizzle({ client: native }),
      close: () => native.close(),
    }
  } catch (error) {
    native.close()
    throw error
  }
}

export type DatabaseConnection = ReturnType<typeof openDatabase>
