import { parseArgs } from "node:util"
import { hash } from "../src/chain/rpc.ts"
import { loadConfig } from "../src/config.ts"
import { monitorLimits } from "../src/monitor/limits.ts"
import { preflightRuntime } from "../src/operator/runtime-preflight.ts"

const usage =
  "Usage: bun scripts/runtime-preflight.ts --config <path> --genesis <hash> --block <hash>"

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      genesis: { type: "string" },
      block: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) console.log(usage)
  else {
    if (!values.config || !values.genesis || !values.block)
      throw new Error(usage)
    const report = await preflightRuntime(
      await loadConfig(values.config),
      hash(values.genesis),
      hash(values.block),
      AbortSignal.timeout(monitorLimits.evaluationTimeoutMs),
    )
    console.log(JSON.stringify(report, null, 2))
    if (report.checks.some(({ outcome }) => outcome.kind !== "runnable"))
      process.exitCode = 2
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Runtime preflight failed.",
  )
  process.exitCode = 1
}
