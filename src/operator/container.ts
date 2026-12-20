import { setTimeout as sleep } from "node:timers/promises"
import { loadConfig } from "../config.ts"
import { startService } from "../core/service.ts"
import { runCli } from "../main.ts"
import { releaseDirectory } from "../update/release.ts"
import { ReleaseUpdates } from "../update/service.ts"
import { buildRevision, buildVersion } from "../update/version.ts"
import { checkOperatorStartup } from "./preflight.ts"
import {
  formatOperatorStatus,
  operatorResultsPending,
  operatorStatus,
} from "./status.ts"

export async function runOperator(
  args: string[],
  configPath: string,
  imageRevision?: string,
) {
  const [command, ...options] = args
  if (command === "version" && options.length === 0) {
    console.log(buildVersion)
    return 0
  }
  if (command === "start" && options.length === 0) {
    return runCli(["--config", configPath], async (context) => {
      await checkOperatorStartup(context.config, context.signal, "local")
      console.error("Configuration checks passed. Starting chain workers.")
      const updates =
        imageRevision && buildRevision
          ? new ReleaseUpdates(releaseDirectory, imageRevision, buildRevision)
          : undefined
      await startService(context, [], updates)
    })
  }
  if (
    command === "check" &&
    (options.length === 0 || (options.length === 1 && options[0] === "--local"))
  ) {
    await checkOperatorStartup(
      await loadConfig(configPath),
      new AbortController().signal,
      options[0] ? "local" : "rpc",
    )
    console.log("Startup checks passed.")
    return 0
  }
  if (
    command === "status" &&
    options.every((option) => option === "--json" || option === "--wait")
  ) {
    const config = await loadConfig(configPath)
    const wait = options.includes("--wait")
    const deadline = performance.now() + 120_000
    let status = await operatorStatus(config)
    while (
      wait &&
      operatorResultsPending(status) &&
      performance.now() < deadline
    ) {
      await sleep(2_000)
      status = await operatorStatus(config)
    }
    console.log(
      options.includes("--json")
        ? JSON.stringify({ version: buildVersion, ...status }, null, 2)
        : `Version · ${buildVersion}\n${formatOperatorStatus(status)}`,
    )
    if (wait && operatorResultsPending(status)) {
      console.error(
        "Monitor checkpoints or current check results are still pending. Check status again or follow the service logs.",
      )
      return 2
    }
    return 0
  }
  if (command === "test-chat" && options.length === 1 && options[0]) {
    const { testChatRoute } = await import("./chat-test.ts")
    const timeout = setTimeout(() => {
      console.error(
        "The chat provider did not confirm delivery in time. Check the destination before retrying.",
      )
      process.exit(1)
    }, 30_000)
    try {
      await testChatRoute(await loadConfig(configPath), options[0])
    } finally {
      clearTimeout(timeout)
    }
    console.log(`Test message delivered via ${options[0]}.`)
    return 0
  }
  throw new Error(
    "Use start, check [--local], status [--json] [--wait], version, or test-chat <route>.",
  )
}
