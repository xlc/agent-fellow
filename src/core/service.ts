import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { assetHubGenesis } from "../chain/polkadot-genesis.ts"
import { type Config, monitorConfig } from "../config.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
  recordMonitorFinality,
} from "../db/core-repository.ts"
import { readMonitorPosition } from "../db/state-repository.ts"
import { canResumeMonitor } from "../db/state-types.ts"
import { createLogger, observeCoreLogs } from "../logger.ts"
import type { StartService } from "../main.ts"
import { MatrixCommands } from "../notifications/matrix-commands.ts"
import { runChatWebhook } from "../notifications/webhook.ts"
import {
  GovernanceDispatcher,
  type GovernanceTarget,
} from "./governance-dispatcher.ts"
import { hasConfiguredSuppression, KnownIssueReporter } from "./known-issues.ts"
import { LogForwarder } from "./log-forwarding.ts"
import { NotificationDispatcher } from "./notification-dispatcher.ts"
import type { ResultFrame } from "./protocol.ts"
import { handleResult } from "./rules.ts"
import { runScheduledChecks } from "./scheduled-checks.ts"
import {
  hasScriptWork,
  invalidateScriptResults,
} from "./script-observations.ts"
import { sessionFailureReason } from "./session-failure.ts"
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
    } catch (error) {
      if (signal.aborted) return
      const reason = sessionFailureReason(error)
      if (failures >= chain.retry.attempts) {
        log.error(
          { failures: failures + 1, reason },
          "Session restart limit reached",
        )
        return
      }
      const delay = Math.min(
        chain.retry.initialDelayMs * 2 ** failures,
        chain.retry.maxDelayMs,
      )
      failures++
      log.warn({ retry: failures, delay, reason }, "Restarting session")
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
  const blockedMonitors = new Set<Config["chains"][number]["genesis"]>()
  for (const chain of config.chains) {
    if (!chain.monitor) continue
    const receipt = latestMonitorReceipt(core, chain.genesis)
    if (!receipt) continue
    const log = createLogger().child({
      genesis: chain.genesis,
      role: "monitor",
    })
    try {
      const position = readMonitorPosition(
        monitorConfig(config, chain).statePath,
        chain.genesis,
      )
      if (canResumeMonitor(position, receipt)) continue
      log.error(
        "Monitor state and core receipts differ. Repair the monitor on a stopped copy.",
      )
    } catch {
      log.error("Could not verify the monitor checkpoint against core receipts")
    }
    blockedMonitors.add(chain.genesis)
  }
  let eventsReady = false
  const notifications = new NotificationDispatcher(
    core,
    config,
    matrix,
    [...blockedMonitors],
    () => eventsReady,
  )
  const knownIssues = new KnownIssueReporter(config)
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
    if (chain.monitor && !blockedMonitors.has(chain.genesis)) {
      const projected = monitorConfig(config, chain)
      tasks.push(
        supervise(chain, "monitor", running, (ready) => {
          const suppressed = new Map<string, ResultFrame>()
          return runMonitorSession(entry, chain.genesis, projected, running, {
            record(frame) {
              if (!handleResult(core, config, frame)) return
              notifications.notify()
              if (
                frame.kind === "result" &&
                hasConfiguredSuppression(config.knownIssues, frame)
              )
                suppressed.set(frame.checkId, frame)
            },
            log: forwardMonitorLogs
              ? (line) => forwarding?.record("monitor", line, chain.genesis)
              : undefined,
            status(frame, session) {
              if (chain.genesis === assetHubGenesis) {
                if (frame.kind === "evaluation" && frame.phase === "started")
                  eventsReady = false
                if (frame.kind === "health") {
                  eventsReady = frame.state.kind === "ready"
                  if (eventsReady) notifications.notify()
                }
              }
              if (frame.kind === "health" && frame.state.kind === "ready") {
                const { block, sequence } = frame.state
                recordMonitorFinality(core, chain.genesis, frame.state)
                ready({ block, sequence })
                governance.ready(session, sequence)
                for (const result of suppressed.values()) {
                  if (
                    result.sequence === sequence &&
                    result.block.hash === block.hash
                  )
                    knownIssues.report(result)
                }
                suppressed.clear()
              }
            },
          }).finally(() => {
            if (chain.genesis === assetHubGenesis) eventsReady = false
          })
        }),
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
            (frame) => knownIssues.report(frame),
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
