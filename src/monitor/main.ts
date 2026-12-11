import { openStateSource } from "../chain/client.ts"
import { ChainError, type StateSource } from "../chain/source.ts"
import type { MonitorCheckpoint } from "../db/state-types.ts"
import { loadInvariants } from "../invariants/definition.ts"
import { createLogger } from "../logger.ts"
import { InvariantRegistry } from "../runtime/registry.ts"
import { MonitorTransitions } from "./checkpoint.ts"
import { BestHeadBuffer } from "./head-buffer.ts"
import { type MonitorWork, serveMonitor } from "./monitor.ts"

/** Receive head changes while the single writer awaits RPC or the next pipe write. */
export async function followSelectedHeads(
  source: StateSource,
  registry: InvariantRegistry,
  session: Parameters<MonitorWork>[0],
) {
  const { config, repo, output } = session
  const stop = new AbortController()
  const signal = AbortSignal.any([session.signal, stop.signal])
  const writer = new MonitorTransitions(repo, source, registry, config)
  const buffer = new BestHeadBuffer(source, config.limits)
  buffer.observe(source.getBestObservation())
  let wake = Promise.withResolvers<void>()
  let epoch = 0
  let finalityDirty = true
  let last: { checkpoint: MonitorCheckpoint; epoch: number } | undefined
  const notify = () => wake.resolve()
  const fail = (error: unknown) => stop.abort(error)
  const revoke = () => {
    void output.revoke().catch(fail)
  }
  async function receive() {
    for await (const event of source.heads(signal)) {
      if (event.kind === "finalized" || event.kind === "head-gap") {
        finalityDirty = true
        revoke()
      }
      if (event.kind !== "finalized" && buffer.observe(event)) {
        epoch++
        revoke()
      }
      notify()
    }
    throw new ChainError("session-lost", "Monitor head subscription closed")
  }
  async function apply() {
    for (;;) {
      signal.throwIfAborted()
      if (!buffer.pending && !finalityDirty) {
        // Reclaim one batch at a time until caught up, yielding to incoming heads between batches.
        if (
          repo.cleanup(
            config.limits.snapshotBatchSize,
            config.limits.retainedSyncEvents,
          )
        ) {
          await Bun.sleep(0)
          continue
        }
        wake = Promise.withResolvers<void>()
        await wake.promise
        continue
      }
      await output.evaluation("started")
      const bounded = AbortSignal.any([
        signal,
        AbortSignal.timeout(config.limits.evaluationTimeoutMs),
      ])
      let aligned = false
      try {
        if (buffer.pending) {
          await buffer.runNext(bounded, async (run) => {
            const commit = await writer.prepare(run)
            return () => {
              const checkpoint = commit()
              last = { checkpoint, epoch }
              void output.publish(checkpoint.sequence, null).catch(fail)
            }
          })
        }
        const boundary = source.getFinalizedHead()
        finalityDirty = false
        aligned = await writer.advanceFinality(boundary, bounded)
        bounded.throwIfAborted()
      } finally {
        await output.evaluation("finished")
      }
      if (last) {
        const { checkpoint } = last
        const committed = checkpoint.active?.best.block
        const selected =
          committed?.hash === source.getBestHead().hash ? committed : null
        const ready = aligned && !finalityDirty && last.epoch === epoch
        void output
          .publish(checkpoint.sequence, ready ? selected : null)
          .catch(fail)
      }
    }
  }
  signal.addEventListener("abort", notify, { once: true })
  const tasks = [receive(), apply()]
  try {
    await Promise.race(tasks)
  } finally {
    stop.abort()
    revoke()
    signal.removeEventListener("abort", notify)
    await Promise.allSettled(tasks)
    buffer.clear()
    writer.dispose()
    await output.revoke()
  }
}

function openMonitorSource(
  { config, repo, signal }: Parameters<MonitorWork>[0],
  registry: InvariantRegistry,
) {
  const previous = repo.readCheckpoint().active?.best.watch
  return openStateSource(
    {
      expectedGenesisHash: repo.genesis,
      endpoint: config.rpc,
      probeWatch: async (pin) =>
        (await registry.prepareAt(repo.genesis, pin, previous)).watch,
      trustStorageFeed: config.trustStorageFeed,
      requestTimeoutMs: config.connectionTimeoutMs,
      startupTimeoutMs: config.connectionTimeoutMs,
      // Keep room for the selected queue alongside the node's normal fork and finality window.
      maxPinnedBlocks: Math.min(
        Number.MAX_SAFE_INTEGER,
        128 + config.limits.maxBufferedHeads,
      ),
      maxBufferedBlocks: Math.min(
        Number.MAX_SAFE_INTEGER,
        config.limits.maxBufferedHeads + 1,
      ),
      pageSize: config.limits.snapshotBatchSize,
      fetchConcurrency: config.limits.fetchConcurrency,
    },
    signal,
  )
}

export const startMonitor: MonitorWork = async (session) => {
  const registry = new InvariantRegistry(await loadInvariants(session.config))
  const source = await openMonitorSource(session, registry)
  try {
    await followSelectedHeads(source, registry, session)
  } finally {
    source.close()
  }
}

if (import.meta.main) {
  try {
    await serveMonitor(startMonitor)
  } catch (error) {
    createLogger().error({ err: error }, "Monitor session failed")
    process.exitCode = 1
  }
}
