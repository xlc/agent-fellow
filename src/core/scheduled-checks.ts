import { setTimeout as sleep } from "node:timers/promises"
import { openHeadSource } from "../chain/client.ts"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import type { ObservationResult } from "./observations.ts"
import {
  classifyScriptResults,
  invalidateScriptResults,
  recordScriptResult,
} from "./script-observations.ts"
import { runCheck } from "./scripts.ts"

type Chain = Config["chains"][number]

/** One interval per check, one shared read-only chain session, and one branch classifier. */
export async function runScheduledChecks(
  core: DatabaseConnection,
  config: Config,
  chain: Chain,
  signal: AbortSignal,
  notify: () => void,
  ready: () => void,
  report?: (frame: ObservationResult) => void,
) {
  const source = await openHeadSource(
    {
      endpoint: chain.rpc,
      expectedGenesisHash: chain.genesis,
      requestTimeoutMs: chain.connectionTimeoutMs,
      startupTimeoutMs: chain.connectionTimeoutMs,
    },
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
        AbortSignal.any([
          running,
          AbortSignal.timeout(chain.connectionTimeoutMs),
        ]),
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
  async function schedule(check: Chain["checks"][number]) {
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
      // Skip interval boundaries that elapsed during the run.
      const elapsed = performance.now() - start
      await sleep(check.intervalMs - (elapsed % check.intervalMs), undefined, {
        signal: running,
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
