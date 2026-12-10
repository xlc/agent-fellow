import { fileURLToPath } from "node:url"
import { openDatabase } from "./connection.ts"

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle/core/", import.meta.url),
)
const coreTables = ["observations", "incidents", "actions", "attempts"]

export function openCoreDatabase(path: string) {
  return openDatabase(path, migrationsFolder, (_native, tables) => {
    if (!coreTables.every((name) => tables.has(name)))
      throw new Error("Existing database is not a migrated core database")
  })
}
