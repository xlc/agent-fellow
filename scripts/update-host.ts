import { existsSync } from "node:fs"
import {
  initializeUpdater,
  runUpdater,
  updaterStatus,
} from "../src/update/host.ts"

const stop = new AbortController()
const abort = () => stop.abort()
process.on("SIGTERM", abort)
process.on("SIGINT", abort)

try {
  const [command, ...extra] = process.argv.slice(2)
  if (extra.length || !existsSync("compose.yaml"))
    throw new Error(
      "Run update-host init, serve, or status from the Compose project directory.",
    )
  const directory = process.cwd()
  if (command === "init") await initializeUpdater(directory, stop.signal)
  else if (command === "serve") await runUpdater(directory, stop.signal)
  else if (command === "status") console.log(updaterStatus(directory))
  else throw new Error("Use update-host init, serve, or status.")
} catch (error) {
  if (!stop.signal.aborted) {
    console.error(
      error instanceof Error ? error.message : "Host updater failed",
    )
    process.exitCode = 1
  }
} finally {
  process.off("SIGTERM", abort)
  process.off("SIGINT", abort)
}
