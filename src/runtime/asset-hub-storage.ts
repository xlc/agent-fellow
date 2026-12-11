import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { storageFor } from "../invariants/papi-storage.ts"

export const assetHubStorage = await storageFor(assetHub)

export const assetHubMigrationStorage = {
  upgrade: assetHubStorage("System", "LastRuntimeUpgrade"),
  cursor: assetHubStorage("MultiBlockMigrations", "Cursor"),
}
