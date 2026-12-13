import { parseArgs } from "node:util"
import { loadConfig } from "../src/config.ts"
import { repairMonitor } from "../src/operator/repair-monitor.ts"
import { hashSchema } from "../src/types.ts"

const stop = new AbortController()
const abort = () => stop.abort()
process.on("SIGINT", abort)
process.on("SIGTERM", abort)
try {
  const { values } = parseArgs({
    options: { config: { type: "string" }, genesis: { type: "string" } },
  })
  const genesis = hashSchema.safeParse(values.genesis)
  if (!values.config || !genesis.success)
    throw new Error(
      "Usage: bun --no-env-file scripts/repair-monitor.ts --config <stopped-copy-config.ts> --genesis <hash>",
    )
  const config = await loadConfig(values.config, undefined, true)
  await repairMonitor(config, genesis.data, stop.signal)
  console.log("Installed repaired monitor checkpoint")
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Monitor repair failed",
  )
  process.exitCode = 1
} finally {
  process.off("SIGINT", abort)
  process.off("SIGTERM", abort)
}
