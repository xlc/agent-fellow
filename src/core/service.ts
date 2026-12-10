import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { type Config, monitorConfig } from "../config.ts"
import { openCoreDatabase } from "../db/core-repository.ts"
import { createLogger } from "../logger.ts"
import type { StartService } from "../main.ts"
import { discardUnsignedAttempts } from "./governance-attempts.ts"
import { NotificationDispatcher } from "./notification-dispatcher.ts"
import { readyPauseClaims, recordPauseDecision } from "./pause-plans.ts"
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
  discardUnsignedAttempts(core)
  invalidateScriptResults(core)
  const tasks = [notifications.run(running)]
  for (const chain of config.chains) {
    if (chain.monitor) {
      const projected = monitorConfig(config, chain)
      tasks.push(
        supervise(chain, "monitor", running, (ready) =>
          runMonitorSession(entry, chain.genesis, projected, running, {
            record,
            status(frame, session) {
              if (frame.kind === "health" && frame.state.kind === "ready") {
                ready({
                  block: frame.state.block,
                  sequence: frame.state.sequence,
                })
                for (const claim of readyPauseClaims(
                  core,
                  config,
                  session,
                  frame.state.sequence,
                )) {
                  if (config.dryRun)
                    recordPauseDecision(core, claim, "dry-run", null)
                  else
                    recordPauseDecision(core, claim, "blocked", {
                      reason: "no-verified-runtime-adapter",
                    })
                }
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
    stop.abort()
    await Promise.allSettled(tasks)
  }
}
