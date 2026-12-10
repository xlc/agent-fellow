import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { type Config, monitorConfig } from "../config.ts"
import { openCoreDatabase } from "../db/core-repository.ts"
import { createLogger } from "../logger.ts"
import type { StartService } from "../main.ts"
import { NotificationDispatcher } from "./notification-dispatcher.ts"
import type { DurableFrame } from "./protocol.ts"
import { handleResult } from "./rules.ts"
import { runMonitorSession } from "./supervisor.ts"

const entry = fileURLToPath(new URL("../monitor/main.ts", import.meta.url))
async function supervise(
  config: Config,
  chain: Config["chains"][number],
  signal: AbortSignal,
  record: (frame: DurableFrame) => undefined,
) {
  const projected = monitorConfig(config, chain)
  const log = createLogger().child({ genesis: chain.genesis })
  let failures = 0
  let delay = chain.retry.initialDelayMs
  while (!signal.aborted) {
    try {
      await runMonitorSession(entry, chain.genesis, projected, signal, {
        record,
        status(frame) {
          if (frame.kind === "health" && frame.state.kind === "ready") {
            failures = 0
            delay = chain.retry.initialDelayMs
          }
        },
      })
    } catch {
      if (signal.aborted) return
      if (failures >= chain.retry.attempts) {
        log.error({ failures: failures + 1 }, "Monitor restart limit reached")
        return
      }
      failures++
      log.warn({ retry: failures, delay }, "Restarting monitor")
      await sleep(delay, undefined, { signal })
      delay = Math.min(delay * 2, chain.retry.maxDelayMs)
    }
  }
}

export const startService: StartService = async ({
  config,
  signal,
  onClose,
}) => {
  signal.throwIfAborted()
  const core = openCoreDatabase(join(config.dataDirectory, "agent.sqlite"))
  onClose(core.close)
  const stop = new AbortController()
  const running = AbortSignal.any([signal, stop.signal])
  const notifications = new NotificationDispatcher(core, config)
  const record = (frame: DurableFrame): undefined => {
    if (handleResult(core, config, frame)) notifications.notify()
  }
  const tasks = [notifications.run(running)]
  for (const chain of config.chains)
    if (chain.monitor) tasks.push(supervise(config, chain, running, record))
  try {
    await Promise.all(tasks)
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    stop.abort()
    await Promise.allSettled(tasks)
  }
}
