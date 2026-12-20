import { setTimeout as sleep } from "node:timers/promises"
import { loadConfig } from "../src/config.ts"
import { startService } from "../src/core/service.ts"
import { runCli } from "../src/main.ts"
import { checkOperatorStartup } from "../src/operator/preflight.ts"
import { formatOperatorStatus, operatorStatus } from "../src/operator/status.ts"
import { buildVersion } from "../src/update/version.ts"

const configPath = "/opt/agent-fellow/config.ts"

async function run(args: string[]) {
  const [command, ...options] = args
  if (command === "version" && options.length === 0) {
    console.log(buildVersion)
    return 0
  }
  if (command === "start" && options.length === 0) {
    return runCli(["--config", configPath], async (context) => {
      await checkOperatorStartup(context.config, context.signal, "local")
      console.error("Configuration checks passed. Starting chain workers.")
      await startService(context)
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
    const needsResults = (status: Awaited<ReturnType<typeof operatorStatus>>) =>
      status.chains.some(({ checks }) =>
        checks.some(
          ({ result, stale, checkpointState }) =>
            !result ||
            stale ||
            (checkpointState !== null && checkpointState !== "aligned"),
        ),
      )
    let status = await operatorStatus(config)
    while (wait && needsResults(status) && performance.now() < deadline) {
      await sleep(2_000)
      status = await operatorStatus(config)
    }
    console.log(
      options.includes("--json")
        ? JSON.stringify({ version: buildVersion, ...status }, null, 2)
        : `Version · ${buildVersion}\n${formatOperatorStatus(status)}`,
    )
    if (wait && needsResults(status)) {
      console.error(
        "Current check results are still pending. Check status again or follow the service logs.",
      )
      return 2
    }
    return 0
  }
  if (command === "test-chat" && options.length === 1 && options[0]) {
    const { testChatRoute } = await import("../src/operator/chat-test.ts")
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

try {
  process.exitCode = await run(process.argv.slice(2))
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Operator command failed.",
  )
  process.exitCode = 1
}
