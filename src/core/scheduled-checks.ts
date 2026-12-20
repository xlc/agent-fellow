import { openHeadSource } from "../chain/client.ts"
import { rpcDeadline } from "../chain/rpc.ts"
import { type ChainConfig, type Config, chainSourceOptions } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { ObservationResult } from "./observations.ts"
import {
  classifyScriptResults,
  invalidateScriptResults,
  recordScriptResult,
} from "./script-observations.ts"
import { runCheck } from "./scripts.ts"

export type IdleChecks = Map<ChainConfig["checks"][number], () => void>

/** One interval per check, one shared read-only chain session, and one branch classifier. */
export async function runScheduledChecks(
  core: DatabaseConnection,
  config: Config,
  chain: ChainConfig,
  signal: AbortSignal,
  {
    idleChecks,
    notify,
    ready,
    report,
  }: {
    idleChecks: IdleChecks
    notify: () => void
    ready: () => void
    report?: (frame: ObservationResult) => void
  },
) {
  const source = await openHeadSource(
    chainSourceOptions(chain.genesis, chain),
    signal,
  )
  const stop = new AbortController()
  const running = AbortSignal.any([signal, stop.signal])
  let changed = Promise.withResolvers<void>()
  const refresh = () => changed.resolve()
  async function reconcile() {
    for (;;) {
      await changed.promise
      running.throwIfAborted()
      changed = Promise.withResolvers<void>()
      const classified = await classifyScriptResults(
        core,
        config,
        source,
        rpcDeadline(chain.connectionTimeoutMs, running),
        report,
      )
      if (classified) ready()
      notify()
    }
  }
  async function follow() {
    let previous = source.getBestHead()
    for await (const event of source.heads(running)) {
      if (event.kind === "storage-gap") continue
      if (event.kind !== "finalized") {
        const best = event.kind === "best" ? event.block : event.best.block
        if (
          event.kind === "head-gap" ||
          (best.hash !== previous.hash && best.parentHash !== previous.hash)
        )
          invalidateScriptResults(core, chain.genesis)
        previous = best
      }
      refresh()
    }
    throw new Error("Executable chain subscription closed")
  }
  async function schedule(check: ChainConfig["checks"][number]) {
    for (;;) {
      running.throwIfAborted()
      const start = performance.now()
      const selected = source.getBestObservation()
      await source.withHead(selected.block.hash, running, async (pin) => {
        const { hash, number } = pin.block
        const outcome = await runCheck(
          check.command,
          {
            genesis: chain.genesis,
            label: chain.label,
            checkId: check.id,
            block: { hash, number },
          },
          pin.signal,
        )
        pin.signal.throwIfAborted()
        recordScriptResult(
          core,
          chain.genesis,
          check.id,
          check.revision,
          pin.block,
          outcome,
          selected.observedAt,
        )
        refresh()
      })
      running.throwIfAborted()
      // Skip missed intervals. Only the wait between runs can be shortened by chat.
      const elapsed = performance.now() - start
      const delay = check.intervalMs - (elapsed % check.intervalMs)
      await new Promise<void>((resolve) => {
        function wake() {
          clearTimeout(timer)
          running.removeEventListener("abort", wake)
          idleChecks.delete(check)
          resolve()
        }
        const timer = setTimeout(wake, delay)
        idleChecks.set(check, wake)
        running.addEventListener("abort", wake, { once: true })
      })
    }
  }
  running.addEventListener("abort", refresh, { once: true })
  const tasks: Promise<void>[] = []
  try {
    refresh()
    tasks.push(follow(), reconcile())
    // Install the subscription and classifiers before the first script can finish.
    for (const check of chain.checks) tasks.push(schedule(check))
    await Promise.race(tasks)
  } finally {
    stop.abort()
    source.close()
    invalidateScriptResults(core, chain.genesis)
    await Promise.allSettled(tasks)
    running.removeEventListener("abort", refresh)
  }
}
