import { argv, stderr } from "node:process"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { type Config, ConfigurationError, loadConfig } from "./config.ts"
import { startService as startCore } from "./core/service.ts"
import { createLogger } from "./logger.ts"

type Cleanup = () => void | Promise<void>

export type StartService = (context: {
  config: Config
  signal: AbortSignal
  onClose: (cleanup: Cleanup) => void
}) => Promise<void>

export async function runCli(
  args: string[],
  startService: StartService = startCore,
): Promise<number> {
  let configPath: string
  let forceDryRun: boolean
  try {
    const parsed = await yargs(args)
      .scriptName("agent-fellow")
      .usage("$0 [options]")
      .option("config", {
        type: "string",
        requiresArg: true,
        describe: "Path to the service configuration, relative to the caller",
      })
      .option("dry-run", {
        type: "boolean",
        describe: "Print unsigned governance transactions to stdout",
      })
      .strict()
      .help()
      .exitProcess(false)
      .fail((message, error) => {
        throw error ?? new Error(message)
      })
      .parseAsync(args.length === 0 ? ["--help"] : args)
    if (parsed.help) return 0
    if (parsed._.length) throw new Error("Unexpected positional argument")
    if (parsed["dry-run"] === false) {
      throw new Error(
        "Set dryRun to false in the configuration to enable live governance",
      )
    }
    if (typeof parsed.config !== "string" || parsed.config.length === 0) {
      stderr.write("Provide a single --config <path>\n")
      return 1
    }
    configPath = parsed.config
    forceDryRun = parsed["dry-run"] === true
  } catch (error) {
    stderr.write(
      `${error instanceof Error ? error.message : "Invalid CLI arguments"}\n`,
    )
    return 1
  }

  const logger = createLogger()
  const controller = new AbortController()
  const cleanups: Cleanup[] = []
  const stop = () => controller.abort()
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  let exitCode = 0
  try {
    const cancelled = new Promise<undefined>((done) => {
      controller.signal.addEventListener("abort", () => done(undefined), {
        once: true,
      })
    })
    const config = await Promise.race([
      loadConfig(configPath, process.env.AGENT_FELLOW_CONFIG_CWD, forceDryRun),
      cancelled,
    ])
    if (config && !controller.signal.aborted) {
      await startService({
        config,
        signal: controller.signal,
        onClose: (cleanup) => cleanups.push(cleanup),
      })
    }
  } catch (error) {
    if (!(controller.signal.aborted && error === controller.signal.reason)) {
      exitCode = 1
      if (error instanceof ConfigurationError) {
        logger.error(error.message)
      } else {
        logger.error("Service startup or execution failed")
      }
    }
  } finally {
    stop()
    let cleanup = cleanups.pop()
    while (cleanup) {
      try {
        await cleanup()
      } catch {
        exitCode = 1
        logger.error("Service resource cleanup failed")
      }
      cleanup = cleanups.pop()
    }
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
  return exitCode
}

if (import.meta.main) process.exitCode = await runCli(hideBin(argv))
