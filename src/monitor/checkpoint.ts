import { isDeepStrictEqual } from "node:util"
import { balanceChanges } from "../chain/account-balances.ts"
import { TargetAncestry } from "../chain/ancestry.ts"
import {
  type BlockRef,
  ChainError,
  type PinnedBlock,
  type StateSource,
  type StorageChange,
} from "../chain/source.ts"
import type { MonitorConfig } from "../config.ts"
import type { EventBranch } from "../db/event-history.ts"
import type {
  FinalizedRepair,
  StateRepository,
} from "../db/state-repository.ts"
import {
  type ActiveState,
  type HeadContext,
  type MigrationObservation,
  type MonitorCheckpoint,
  type ObservationChange,
  type Rollback,
  runtimeIdentity,
  type StagedRollback,
} from "../db/state-types.ts"
import { InvariantRunner } from "../invariants/runner.ts"
import type {
  InvariantRegistry,
  PreparedInvariants,
} from "../runtime/registry.ts"
import type { BalancePolicy } from "../statistics/outliers.ts"
import type { JsonValue } from "../types.ts"
import type { HeadRun } from "./head-buffer.ts"
import { monitorLimits } from "./limits.ts"
import { addressId } from "./prefix-index.ts"
import { downloadGeneration } from "./snapshot.ts"
import { StateStore } from "./state-store.ts"
import {
  orphanedResults,
  planRollback,
  rollbackFrom,
  UnusableRollback,
} from "./synchronizer.ts"
import { prepareStorage, type StorageUpdates } from "./transition.ts"

async function classifyFindings(
  repo: StateRepository,
  ancestry: TargetAncestry,
  afterHeight: number,
  finality: number,
): Promise<EventBranch[]> {
  const changes = new Map<BlockRef["hash"], EventBranch>()
  for (const finding of repo.provisionalFindings(afterHeight)) {
    const branch = !(await ancestry.contains(finding))
      ? "orphaned"
      : finding.number <= finality
        ? "finalized"
        : "selected"
    if (branch !== finding.branch)
      changes.set(finding.hash, { hash: finding.hash, branch })
  }
  return [...changes.values()]
}

const emptyWatch = { keys: [], mainTriePrefixes: [] }

function descriptors(prepared: PreparedInvariants) {
  const { installed, execution } = prepared.runtime
  return execution && runtimeIdentity(execution) !== runtimeIdentity(installed)
    ? [installed, execution]
    : [installed]
}

function context(block: BlockRef, prepared: PreparedInvariants): HeadContext {
  return {
    block,
    watch: prepared.watch,
    runtimes: descriptors(prepared).map(runtimeIdentity),
    ...(prepared.accounts && { balanceLayout: prepared.accounts.layout }),
  }
}

export async function activateFinalizedRepair(
  repo: StateRepository,
  pin: PinnedBlock,
  registry: InvariantRegistry,
  repair: FinalizedRepair,
) {
  const expected = repo.readCheckpoint()
  const prepared = await registry.prepareAt(repo.genesis, pin)
  const generation = await downloadGeneration(
    repo,
    pin,
    prepared.watch,
    monitorLimits.snapshotBatchSize,
  )
  try {
    pin.signal.throwIfAborted()
    return repo.activateGeneration(
      {
        expected,
        generation,
        best: context(pin.block, prepared),
        finalized: pin.block,
        path: [],
        changes: [],
        metadata: descriptors(prepared),
        observations: [],
        results: [],
      },
      repair,
    )
  } finally {
    repo.abandonGeneration(generation)
  }
}

/** Validate the latest report and guard the synchronous commit. */
async function confirmFinality(
  source: StateSource,
  run: HeadRun,
  ancestry: TargetAncestry,
  verified: BlockRef,
) {
  const latest = source.getFinalizedHead()
  if (latest.hash !== verified.hash) await ancestry.verifyFinality(latest)
  // Once the sampled target is finalized, every later finalized head descends from it.
  // A long ancestry read can finish after one or more such notifications.
  if (latest.number >= ancestry.tip.number) return () => run.check()
  return () => {
    run.check()
    const current = source.getFinalizedHead()
    if (current.hash !== latest.hash && !ancestry.includesKnown(current))
      throw new ChainError("incomplete", "Finality changed before commit")
  }
}

/** Stage a complete pinned generation and reverse path. SQLite activation is the publication boundary. */
export async function prepareGeneration(
  repo: StateRepository,
  source: StateSource,
  run: HeadRun,
  registry: InvariantRegistry,
  batchSize: number,
  scanEvents = false,
  outlierSettings?: BalancePolicy | null,
) {
  const finalized = source.getFinalizedHead()
  const prepare = (base: PinnedBlock) =>
    preparePinnedGeneration(
      repo,
      source,
      run,
      registry,
      batchSize,
      base,
      finalized,
      scanEvents,
      outlierSettings,
    )
  // Pin the earlier block as the rollback baseline before the snapshot starts.
  return finalized.number >= run.pin.block.number
    ? prepare(run.pin)
    : source.withBlock(finalized.hash, run.pin.signal, prepare)
}

async function preparePinnedGeneration(
  repo: StateRepository,
  source: StateSource,
  run: HeadRun,
  registry: InvariantRegistry,
  batchSize: number,
  base: PinnedBlock,
  initialFinality: BlockRef,
  scanEvents: boolean,
  outlierSettings?: BalancePolicy | null,
) {
  const expected = repo.readCheckpoint()
  const { pin } = run
  const best = pin.block
  const ancestry = new TargetAncestry(best, source, pin.signal)
  await ancestry.verifyFinality(initialFinality)
  const prior = expected.active
  if (
    prior &&
    (base.block.number < prior.finalized.number ||
      !(await ancestry.contains(prior.finalized)))
  )
    throw new ChainError(
      "incomplete",
      "Snapshot conflicts with durable finality",
    )
  const orphans = prior
    ? await orphanedResults(repo, prior.finalized.number, ancestry)
    : []
  const previous =
    prior && (await ancestry.contains(prior.best.block))
      ? new Map(
          repo
            .readObservations()
            .map(({ id, observation }) => [id, observation.state]),
        )
      : new Map<string, JsonValue>()
  const previousWatch = prior?.best.watch ?? emptyWatch
  const prepared = await registry.prepareAt(repo.genesis, pin, previousWatch)
  const generation = await downloadGeneration(
    repo,
    pin,
    prepared.watch,
    batchSize,
  )
  let runner: InvariantRunner | undefined
  let activated = false
  function discard() {
    if (activated) return
    runner?.dispose()
    repo.abandonGeneration(generation)
  }
  pin.signal.addEventListener("abort", discard, { once: true })
  try {
    run.check()
    const raw = new StateStore(repo.iterateState(generation))
    const current = new InvariantRunner(raw, registry)
    runner = current
    const head = context(best, prepared)
    const metadata = descriptors(prepared)
    let edge: Omit<StagedRollback, "observations"> | undefined
    const latest = source.getFinalizedHead()
    const finalized = latest.number >= best.number ? best : base.block
    if (best.hash !== finalized.hash) {
      const prior = await registry.prepareAt(repo.genesis, base, previousWatch)
      const undo = await prepareStorage(base, head, prior.watch, raw)
      metadata.push(...descriptors(prior))
      edge = {
        from: context(base.block, prior),
        to: best,
        undo,
        kind: best.parentHash === base.block.hash ? "direct" : "net",
      }
    }
    const check = await confirmFinality(source, run, ancestry, initialFinality)
    const eventBranches = await classifyFindings(
      repo,
      ancestry,
      prior?.finalized.number ?? -1,
      finalized.number,
    )
    return () => {
      try {
        run.check()
        const { results, observations } = current.settle(
          prepared,
          { blockHash: best.hash, covered: prepared.watch },
          [],
          {
            observedAt: run.head.observedAt,
            blockNumber: best.number,
            continuous: false,
            previous,
          },
        )
        const next = settledObservations(registry, previous, observations)
        // A sample on the surviving branch at or below finality also belongs to its baseline.
        const baseline =
          prior && prior.best.block.number <= finalized.number
            ? previous
            : new Map<string, JsonValue>()
        const activationPath = edge
          ? [{ ...edge, observations: observationDiff(next, baseline) }]
          : []
        check()
        const checkpoint = repo.activateGeneration({
          expected,
          generation,
          best: head,
          finalized,
          changes: [],
          path: activationPath,
          orphans,
          eventBranches,
          scanEvents,
          outlierSettings,
          syncEvent: prior
            ? { reason: "rebuild", from: prior.best.block, to: best }
            : undefined,
          metadata,
          results,
          observations: Array.from(next, ([id, state]) => ({
            id,
            observation: { state },
          })),
        })
        activated = true
        pin.signal.removeEventListener("abort", discard)
        return { checkpoint, runner: current }
      } catch (error) {
        discard()
        throw error
      }
    }
  } catch (error) {
    discard()
    throw error
  }
}

function applyObservations(
  state: Map<string, JsonValue>,
  changes: readonly ObservationChange[],
) {
  for (const { id, observation } of changes) {
    if (observation === null) state.delete(id)
    else state.set(id, observation.state)
  }
}
/** A check can defer or fail before recording a new sample. Preserve its last evidence. */
function settledObservations(
  registry: InvariantRegistry,
  previous: ReadonlyMap<string, JsonValue>,
  observations: readonly MigrationObservation[],
) {
  const next = new Map<string, JsonValue>()
  for (const {
    reference: { id },
  } of registry.checks) {
    const state = previous.get(id)
    if (state !== undefined) next.set(id, state)
  }
  applyObservations(next, observations)
  return next
}

function observationDiff(
  from: ReadonlyMap<string, JsonValue>,
  to: ReadonlyMap<string, JsonValue>,
) {
  const changes: ObservationChange[] = []
  for (const [id, state] of to) {
    if (!isDeepStrictEqual(from.get(id), state))
      changes.push({ id, observation: { state } })
  }
  for (const id of from.keys())
    if (!to.has(id)) changes.push({ id, observation: null })
  return changes
}

/** Compose tip → previous tip → edge source, dropping changes that cancel out. */
function refreshUndo(
  edge: Rollback,
  tipUndo: readonly StorageChange[],
  raw: StateStore,
) {
  const additions = new Map(tipUndo.map((row) => [addressId(row), row]))
  const undo: StorageChange[] = []
  for (const row of edge.undo) {
    // An overlapping address must recover its value at the original edge source.
    if (additions.delete(addressId(row))) raw.stageChange(undo, row)
    else undo.push(row)
  }
  for (const row of additions.values()) undo.push(row)
  return undo
}

/** The chain's single writer owns this cache. A failed or superseded transition reloads from SQLite. */
export class MonitorTransitions {
  #runner?: InvariantRunner
  constructor(
    private readonly repo: StateRepository,
    private readonly source: StateSource,
    private readonly registry: InvariantRegistry,
    private readonly config: MonitorConfig,
  ) {
    if (repo.genesis !== source.genesisHash)
      throw new Error("State repository and RPC genesis differ")
  }
  dispose() {
    this.#runner?.dispose()
    this.#runner = undefined
  }
  /** A boundary on an incoming branch waits for the best-head transition to apply it. */
  async advanceFinality(
    finalized: BlockRef,
    signal: AbortSignal,
  ): Promise<BlockRef | undefined> {
    const { repo, source } = this
    const expected = repo.readCheckpoint()
    const active = expected.active
    if (!active) return
    const old = active.finalized
    if (finalized.hash === old.hash) return old
    if (finalized.number <= old.number) {
      if (await new TargetAncestry(old, source, signal).contains(finalized))
        return old
      throw new ChainError("incomplete", "Conflicting finalized ancestry")
    }
    // An intermediate boundary may require a snapshot after the ancestry lookup.
    const release =
      finalized.number < active.best.block.number
        ? source.retainBlock(finalized.hash)
        : undefined
    try {
      const applied = new TargetAncestry(active.best.block, source, signal)
      if (!(await applied.contains(finalized))) {
        if (await new TargetAncestry(finalized, source, signal).contains(old))
          return
        throw new ChainError("incomplete", "Conflicting finalized ancestry")
      }
      const eventBranches = await classifyFindings(
        repo,
        applied,
        old.number,
        finalized.number,
      )
      const newer: Rollback[] = []
      let endpoint = active.best
      while (endpoint.block.number > finalized.number) {
        const edge = rollbackFrom(repo, endpoint.block, old)
        if (edge.from.block.number < finalized.number) {
          const raw = new StateStore(repo.iterateState(active.generation))
          for (const prior of newer) raw.applyTransition(prior.undo)
          await source.withBlock(finalized.hash, signal, async (pin) => {
            const prepared = await this.registry.prepareAt(
              repo.genesis,
              pin,
              edge.from.watch,
            )
            const undo = await prepareStorage(
              pin,
              endpoint,
              prepared.watch,
              raw,
            )
            pin.signal.throwIfAborted()
            repo.advanceFinality(
              expected,
              finalized,
              {
                kind:
                  endpoint.block.parentHash === finalized.hash
                    ? "direct"
                    : "net",
                from: context(finalized, prepared),
                to: endpoint.block,
                undo,
                // Preserve the last actual observations preceding the skipped interval.
                observations: edge.observations,
              },
              descriptors(prepared),
              eventBranches,
            )
          })
          return finalized
        }
        newer.push(edge)
        endpoint = edge.from
      }
      signal.throwIfAborted()
      repo.advanceFinality(
        expected,
        finalized,
        undefined,
        undefined,
        eventBranches,
      )
      return finalized
    } finally {
      release?.()
    }
  }

  private async isLagging(active: ActiveState, pin: PinnedBlock) {
    const target = pin.block
    if (target.number < active.finalized.number) return true
    let block = active.best.block
    while (block.number > target.number) {
      if (block.parentHash === target.hash) return true
      try {
        const edge = rollbackFrom(this.repo, block, active.finalized)
        if (edge.from.block.number < target.number) break
        block = edge.from.block
      } catch (error) {
        if (!(error instanceof UnusableRollback)) throw error
        break
      }
    }
    // A net edge can skip the incoming height. A lagging peer may also
    // lack the intermediate headers needed to prove a competing branch.
    try {
      return await new TargetAncestry(block, this.source, pin.signal).contains(
        target,
      )
    } catch (error) {
      if (error instanceof ChainError && error.kind === "unavailable")
        return true
      throw error
    }
  }

  async prepare(run: HeadRun): Promise<(() => MonitorCheckpoint) | undefined> {
    const { repo, source, registry } = this
    const expected = repo.readCheckpoint()
    if (expected.active) {
      if (
        run.pin.block.number < expected.active.best.block.number &&
        (await this.isLagging(expected.active, run.pin))
      )
        return
      try {
        if (!this.#runner) {
          let block = expected.active.best.block
          const boundary = expected.active.finalized
          while (block.number > boundary.number)
            block = rollbackFrom(repo, block, boundary).from.block
        }
        return await this.prepareWarm(run, expected, expected.active)
      } catch (error) {
        if (!(error instanceof UnusableRollback)) throw error
      }
    }
    this.dispose()
    const activate = await prepareGeneration(
      repo,
      source,
      run,
      registry,
      monitorLimits.snapshotBatchSize,
      this.config.largeTransferMinimum !== undefined,
      this.config.balanceOutliers ?? null,
    )
    return () => {
      const { runner, checkpoint } = activate()
      this.#runner = runner
      return checkpoint
    }
  }

  private async prepareWarm(
    run: HeadRun,
    expected: MonitorCheckpoint,
    active: ActiveState,
  ) {
    const { repo, source, registry } = this
    const { pin } = run
    const best = pin.block
    const ancestry = new TargetAncestry(best, source, pin.signal)
    const { anchor, reverse, orphans } = await planRollback(
      repo,
      active,
      ancestry,
    )
    const durable = new Map(
      repo
        .readObservations()
        .map(({ id, observation }) => [id, observation.state]),
    )
    const previous = reverse.length ? new Map(durable) : durable
    const incoming =
      anchor.block.hash === best.hash && best.number > active.finalized.number
        ? rollbackFrom(repo, best, active.finalized)
        : undefined
    const raw =
      this.#runner?.sdk.raw ??
      new StateStore(repo.iterateState(active.generation))
    const rewrites = reverse.length ? new Map<string, StorageChange>() : null
    if (rewrites) {
      this.dispose()
      for (const edge of reverse) {
        applyObservations(previous, edge.observations)
        const delta = raw.applyTransition(edge.undo)
        for (const change of delta.changes)
          rewrites.set(addressId(change), change)
      }
    }
    this.#runner ??= new InvariantRunner(raw, registry)
    const current = this.#runner
    const discard = () => {
      if (current === this.#runner) this.dispose()
    }
    pin.signal.addEventListener("abort", discard, { once: true })
    try {
      run.check()
      const prepared = await registry.prepareAt(repo.genesis, pin, anchor.watch)
      const head = context(best, prepared)
      let updates: StorageUpdates | undefined
      if (run.recovery === "startup" && best.hash === active.best.block.hash) {
        updates = "checkpoint"
      } else if (run.recovery === null) {
        updates = {
          feed: source,
          waitMs: Math.min(250, this.config.connectionTimeoutMs),
        }
      }
      const changes = await prepareStorage(
        pin,
        anchor,
        head.watch,
        raw,
        updates,
      )
      const check = await confirmFinality(
        source,
        run,
        ancestry,
        active.finalized,
      )
      const eventBranches = await classifyFindings(
        repo,
        ancestry,
        anchor.block.number,
        active.finalized.number,
      )
      return () => {
        try {
          check()
          const { accounts } = prepared
          const direct =
            best.parentHash === anchor.block.hash &&
            best.number === anchor.block.number + 1
          const { delta, results, observations } = current.settle(
            prepared,
            { blockHash: best.hash, covered: head.watch },
            changes,
            {
              blockNumber: best.number,
              observedAt: run.head.observedAt,
              continuous: best.parentHash === anchor.block.hash,
              previous,
            },
          )
          const balances =
            accounts && direct && accounts.layout === anchor.balanceLayout
              ? balanceChanges(accounts, delta)
              : undefined
          const next = settledObservations(registry, previous, observations)
          const observationUndo = observationDiff(next, previous)
          const path: StagedRollback[] = []
          if (anchor.block.hash !== best.hash) {
            path.push({
              kind: direct ? "direct" : "net",
              from: anchor,
              to: best,
              undo: delta.undo,
              observations: observationUndo,
            })
          } else if (incoming) {
            const changed =
              delta.undo.length ||
              observationUndo.length ||
              !isDeepStrictEqual(anchor, head)
            if (changed) {
              const baseline = new Map(previous)
              applyObservations(baseline, incoming.observations)
              path.push({
                ...incoming,
                undo: refreshUndo(incoming, delta.undo, raw),
                observations: observationDiff(next, baseline),
              })
            }
          }
          if (rewrites) {
            for (const row of delta.changes) rewrites.set(addressId(row), row)
          }
          const skipped =
            best.hash !== active.best.block.hash &&
            best.parentHash !== active.best.block.hash
          const metadata = descriptors(prepared).filter(
            (runtime) => !anchor.runtimes.includes(runtimeIdentity(runtime)),
          )
          const changedObservations = observationDiff(durable, next)
          check()
          const checkpoint = repo.commitTransition({
            expected,
            best: head,
            finalized: active.finalized,
            anchor: path[0]?.from.block ?? anchor.block,
            path,
            changes: rewrites ? [...rewrites.values()] : delta.changes,
            metadata,
            observations: changedObservations,
            results,
            orphans,
            eventBranches,
            scanEvents: this.config.largeTransferMinimum !== undefined,
            outlierSettings: this.config.balanceOutliers ?? null,
            balanceChanges: balances,
            syncEvent: skipped
              ? {
                  reason: run.recovery ?? "reconcile",
                  from: active.best.block,
                  to: best,
                }
              : undefined,
          })
          pin.signal.removeEventListener("abort", discard)
          return checkpoint
        } catch (error) {
          discard()
          throw error
        }
      }
    } catch (error) {
      discard()
      throw error
    }
  }
}
