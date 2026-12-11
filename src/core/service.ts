import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { type Config, monitorConfig } from "../config.ts"
import { openCoreDatabase } from "../db/core-repository.ts"
import { createLogger, observeCoreLogs } from "../logger.ts"
import type { StartService } from "../main.ts"
import { MatrixCommands } from "../notifications/matrix-commands.ts"
import { runChatWebhook } from "../notifications/webhook.ts"
import {
  GovernanceDispatcher,
  type GovernanceTarget,
} from "./governance-dispatcher.ts"
import { LogForwarder } from "./log-forwarding.ts"
import { NotificationDispatcher } from "./notification-dispatcher.ts"
import type { DurableFrame, ResultFrame } from "./protocol.ts"
import { handleResult } from "./rules.ts"
import { runScheduledChecks } from "./scheduled-checks.ts"
import {
  hasScriptWork,
  invalidateScriptResults,
} from "./script-observations.ts"
import { runMonitorSession } from "./supervisor.ts"

const entry = fileURLToPath(new URL("../monitor/main.ts", import.meta.url))
async function supervise(
  chain: Config["chains"][number],
  role: "monitor" | "executable",
  signal: AbortSignal,
  session: (
    ready: (checkpoint?: Pick<ResultFrame, "block" | "sequence">) => void,
  ) => Promise<void>,
) {
  const log = createLogger().child({ genesis: chain.genesis, role })
  let failures = 0
  while (!signal.aborted) {
    try {
      log.info("Starting chain session")
      let synchronized = false
      await session((checkpoint) => {
        if (synchronized) return
        log.info(checkpoint ?? {}, "Chain session ready")
        synchronized = true
        failures = 0
      })
      if (!signal.aborted) throw new Error("Session ended")
    } catch {
      if (signal.aborted) return
      if (failures >= chain.retry.attempts) {
        log.error({ failures: failures + 1 }, "Session restart limit reached")
        return
      }
      const delay = Math.min(
        chain.retry.initialDelayMs * 2 ** failures,
        chain.retry.maxDelayMs,
      )
      failures++
      log.warn({ retry: failures, delay }, "Restarting session")
      await sleep(delay, undefined, { signal })
    }
  }
}

export async function startService(
  { config, signal, onClose }: Parameters<StartService>[0],
  targets: readonly GovernanceTarget[] = [],
) {
  signal.throwIfAborted()
  const core = openCoreDatabase(join(config.dataDirectory, "agent.sqlite"))
  onClose(core.close)
  const stop = new AbortController()
  const running = AbortSignal.any([signal, stop.signal])
  const matrix = new Map<string, MatrixCommands>()
  for (const provider of config.chatProviders) {
    if (provider.kind === "matrix" && provider.commands)
      matrix.set(
        provider.id,
        new MatrixCommands(core, config, provider, provider.commands),
      )
  }
  const notifications = new NotificationDispatcher(core, config, matrix)
  const record = (frame: DurableFrame): undefined => {
    if (handleResult(core, config, frame)) notifications.notify()
  }
  const governance = new GovernanceDispatcher(core, config, targets)
  const forwarding = config.logForwarding.length
    ? new LogForwarder(config, (id, text, signal) =>
        notifications.sendLog(id, text, signal),
      )
    : undefined
  const stopObserving =
    forwarding && observeCoreLogs((line) => forwarding.record("core", line))
  const forwardMonitorLogs = config.logForwarding.some(({ sources }) =>
    sources.includes("monitor"),
  )
  invalidateScriptResults(core)
  const tasks = [
    notifications.run(running),
    governance.run(running),
    runChatWebhook(core, config, running),
    ...Array.from(matrix.values(), (session) => session.run(running)),
  ]
  if (forwarding) tasks.push(forwarding.run(running))
  for (const chain of config.chains) {
    if (chain.monitor) {
      const projected = monitorConfig(config, chain)
      tasks.push(
        supervise(chain, "monitor", running, (ready) =>
          runMonitorSession(entry, chain.genesis, projected, running, {
            record,
            log: forwardMonitorLogs
              ? (line) => forwarding?.record("monitor", line, chain.genesis)
              : undefined,
            status(frame, session) {
              if (frame.kind === "health" && frame.state.kind === "ready") {
                ready({
                  block: frame.state.block,
                  sequence: frame.state.sequence,
                })
                governance.ready(session, frame.state.sequence)
              }
            },
          }),
        ),
      )
    }
    if (chain.checks.length || hasScriptWork(core, chain.genesis)) {
      tasks.push(
        supervise(chain, "executable", running, (ready) =>
          runScheduledChecks(
            core,
            config,
            chain,
            running,
            () => notifications.notify(),
            ready,
          ),
        ),
      )
    }
  }
  try {
    await Promise.all(tasks)
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    stopObserving?.()
    stop.abort()
    await Promise.allSettled(tasks)
  }
}
