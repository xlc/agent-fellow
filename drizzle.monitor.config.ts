import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/monitor-schema.ts",
  out: "./drizzle/monitor",
})
