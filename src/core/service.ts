import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { type ChainConfig, monitorConfig } from "../config.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
  recordMonitorFinality,
} from "../db/core-repository.ts"
import { readMonitorPosition } from "../db/state-repository.ts"
import { canResumeMonitor } from "../db/state-types.ts"
import { createLogger, observeCoreLogs } from "../logger.ts"
import type { StartService } from "../main.ts"
import { createCommandHandler, hasCommands } from "../notifications/commands.ts"
import { MatrixCommands } from "../notifications/matrix-commands.ts"
import { runChatWebhook } from "../notifications/webhook.ts"
import type { Hex } from "../types.ts"
import { UpdateClient } from "../update/client.ts"
import { buildVersion } from "../update/version.ts"
import { type MonitorActivity, renderAgentStatus } from "./agent-status.ts"
import {
  GovernanceDispatcher,
  type GovernanceTarget,
} from "./governance-dispatcher.ts"
import { hasConfiguredSuppression, KnownIssueReporter } from "./known-issues.ts"
import { LogForwarder } from "./log-forwarding.ts"
import { NotificationDispatcher } from "./notification-dispatcher.ts"
import type { ResultFrame } from "./protocol.ts"
import { handleResult } from "./rules.ts"
import { type IdleChecks, runScheduledChecks } from "./scheduled-checks.ts"
import {
  hasScriptWork,
  invalidateScriptResults,
} from "./script-observations.ts"
import { sessionFailureReason } from "./session-failure.ts"
import { runMonitorSession } from "./supervisor.ts"

const entry = fileURLToPath(new URL("../monitor/main.ts", import.meta.url))
async function supervise(
  chain: ChainConfig,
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
      const delay = Math.min(
        chain.retry.initialDelayMs * 2 ** failures,
        chain.retry.maxDelayMs,
      )
      failures++
      const context = { retry: failures, delay, reason }
      if (delay === chain.retry.maxDelayMs)
        log.error(context, "Restarting session")
      else log.warn(context, "Restarting session")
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
  const blockedMonitors = new Set<Hex>()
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
  const monitors = new Map<Hex, MonitorActivity>()
  const idleChecks: IdleChecks = new Map()
  const socket = process.env.AGENT_FELLOW_UPDATE_SOCKET
  const updates =
    socket && config.dryRun
      ? new UpdateClient(
          socket,
          process.env.AGENT_FELLOW_UPDATE_ATTEMPT || undefined,
          running,
        )
      : undefined
  const versionLine = `Version · ${buildVersion}`
  const status = (heading: readonly string[]) =>
    renderAgentStatus(core, config, monitors, blockedMonitors, heading)
  const executeCommand = createCommandHandler(core, config, {
    signal: running,
    idleChecks,
    agentStatus: () =>
      status([
        "Agent Fellow status",
        versionLine,
        ...(updates?.status ? [updates.status] : []),
      ]),
    requestUpdate: updates && ((identity) => updates.request(identity)),
  })
  const matrix = new Map<string, MatrixCommands>()
  for (const provider of config.chatProviders) {
    if (provider.kind === "matrix" && hasCommands(provider))
      matrix.set(
        provider.id,
        new MatrixCommands(config, provider, executeCommand),
      )
  }
  const notifications = new NotificationDispatcher(
    core,
    config,
    matrix,
    [...blockedMonitors],
    (genesis) => {
      const activity = monitors.get(genesis)
      return activity !== "restarting" && activity?.status().kind === "ready"
    },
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
    runChatWebhook(config, executeCommand, running),
    ...Array.from(matrix.values(), (session) => session.run(running)),
  ]
  if (forwarding) tasks.push(forwarding.run(running))
  for (const chain of config.chains) {
    if (chain.monitor && !blockedMonitors.has(chain.genesis)) {
      const projected = monitorConfig(config, chain)
      tasks.push(
        supervise(chain, "monitor", running, (ready) => {
          monitors.delete(chain.genesis)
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
              monitors.set(chain.genesis, session)
              if (frame.kind !== "health" || frame.state.kind !== "ready")
                return
              const { block, sequence } = frame.state
              recordMonitorFinality(core, chain.genesis, frame.state)
              ready({ block, sequence })
              governance.ready(session, sequence)
              notifications.notify()
              for (const result of suppressed.values()) {
                if (
                  result.sequence === sequence &&
                  result.block.hash === block.hash
                )
                  knownIssues.report(result)
              }
              suppressed.clear()
            },
          }).finally(() => {
            if (!running.aborted) monitors.set(chain.genesis, "restarting")
          })
        }),
      )
    }
    if (chain.checks.length || hasScriptWork(core, chain.genesis)) {
      tasks.push(
        supervise(chain, "executable", running, (ready) =>
          runScheduledChecks(core, config, chain, running, {
            idleChecks,
            notify: () => notifications.notify(),
            ready,
            report: (frame) => knownIssues.report(frame),
          }),
        ),
      )
    }
  }
  if (updates)
    tasks.push(
      updates.run(
        config,
        () => status([versionLine]),
        (providerId, destination, text) =>
          notifications.sendText(providerId, destination, text, running),
      ),
    )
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
