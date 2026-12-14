import { openStateSource } from "../chain/client.ts"
import { type BlockRef, ChainError, type StateSource } from "../chain/source.ts"
import { loadInvariants } from "../invariants/definition.ts"
import { InvariantRegistry } from "../runtime/registry.ts"
import { MonitorTransitions } from "./checkpoint.ts"
import { EventScanner } from "./event-scanner.ts"
import { BestHeadBuffer } from "./head-buffer.ts"
import { monitorLimits } from "./limits.ts"
import { type MonitorWork, serveMonitor } from "./monitor.ts"
import { reclaimInactiveGenerations } from "./snapshot.ts"

const identity = ({ hash, number }: BlockRef) => ({ hash, number })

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
  const events =
    config.largeTransferMinimum === undefined && !config.transferOutliers
      ? undefined
      : new EventScanner(
          repo,
          source,
          config.largeTransferMinimum,
          Boolean(config.transferOutliers),
        )
  let scan: AbortController | undefined
  let outliersConfigured = false
  const buffer = new BestHeadBuffer(source)
  buffer.observe(source.getBestObservation())
  let wake = Promise.withResolvers<void>()
  let finalityDirty = true
  let evaluationSequence: number | undefined
  let verified = false
  let published = 0
  const notify = () => wake.resolve()
  const fail = (error: unknown) => stop.abort(error)
  const revoke = () => {
    void output.revoke().catch(fail)
  }
  function publishReady(position = repo.readCheckpoint()) {
    if (evaluationSequence === undefined || !verified || finalityDirty) return
    const active = position.active
    if (!active || active.best.block.hash !== source.getBestHead().hash) return
    published = position.sequence
    void output
      .publish(
        position.sequence,
        {
          block: identity(active.best.block),
          finalized: identity(active.finalized),
        },
        evaluationSequence,
      )
      .catch(fail)
  }
  async function receive() {
    for await (const event of source.heads(signal)) {
      scan?.abort()
      if (event.kind === "finalized" || event.kind === "head-gap")
        finalityDirty = true
      const superseded = event.kind !== "finalized" && buffer.observe(event)
      if (superseded) evaluationSequence = undefined
      if (event.kind === "finalized" || superseded) revoke()
      notify()
    }
    throw new ChainError("session-lost", "Monitor head subscription closed")
  }
  async function apply() {
    for (;;) {
      signal.throwIfAborted()
      if (!buffer.pending && !finalityDirty) {
        if (!outliersConfigured) {
          repo.configureOutliers(config.transferOutliers)
          outliersConfigured = true
        }
        if (events) {
          scan = new AbortController()
          const scanned = await events.scan(
            AbortSignal.any([signal, scan.signal]),
          )
          scan = undefined
          if (scanned && scanned.sequence > published) publishReady(scanned)
          // Make room for statistics during catch-up, even when every scan finds work.
          if (
            buffer.pending ||
            finalityDirty ||
            repo.compactEventScans() ||
            scanned
          ) {
            await Bun.sleep(0)
            continue
          }
        }
        // Reclaim one batch at a time until caught up, yielding to incoming heads between batches.
        if (
          repo.cleanup(
            monitorLimits.snapshotBatchSize,
            monitorLimits.retainedSyncEvents,
          )
        ) {
          await Bun.sleep(0)
          continue
        }
        wake = Promise.withResolvers<void>()
        await (events
          ? Promise.race([wake.promise, Bun.sleep(monitorLimits.eventReadMs)])
          : wake.promise)
        continue
      }
      await output.evaluation("started")
      const bounded = AbortSignal.any([
        signal,
        AbortSignal.timeout(monitorLimits.evaluationTimeoutMs),
      ])
      try {
        if (buffer.pending) {
          await buffer.runNext(bounded, async (run) => {
            const commit = await writer.prepare(run)
            return () => {
              const checkpoint = commit()
              evaluationSequence = checkpoint.sequence
              void output.publish(checkpoint.sequence, null).catch(fail)
            }
          })
        }
        const boundary = source.getFinalizedHead()
        finalityDirty = false
        verified = Boolean(await writer.advanceFinality(boundary, bounded))
        bounded.throwIfAborted()
      } finally {
        await output.evaluation("finished")
      }
      publishReady()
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

const startMonitor: MonitorWork = async (session) => {
  const { config, repo, signal } = session
  const registry = new InvariantRegistry(await loadInvariants(config))
  const { active } = repo.readCheckpoint()
  // Drain previous cold imports before pinning a head and starting its evaluation deadline.
  if (!active)
    await reclaimInactiveGenerations(
      repo,
      monitorLimits.snapshotBatchSize,
      signal,
    )
  const source = await openStateSource(
    {
      expectedGenesisHash: repo.genesis,
      endpoint: config.rpc,
      probeWatch: async (pin) =>
        (await registry.prepareAt(repo.genesis, pin, active?.best.watch)).watch,
      requestTimeoutMs: config.connectionTimeoutMs,
      startupTimeoutMs: config.connectionTimeoutMs,
      // Keep room for the selected queue alongside the node's normal fork and finality window.
      maxPinnedBlocks: 128 + monitorLimits.maxBufferedHeads,
      maxBufferedBlocks: monitorLimits.maxBufferedHeads + 1,
      pageSize: monitorLimits.snapshotBatchSize,
      fetchConcurrency: monitorLimits.fetchConcurrency,
    },
    signal,
  )
  try {
    await followSelectedHeads(source, registry, session)
  } finally {
    source.close()
  }
}

if (import.meta.main) {
  try {
    await serveMonitor(startMonitor)
  } catch {
    process.exitCode = 1
  }
}
