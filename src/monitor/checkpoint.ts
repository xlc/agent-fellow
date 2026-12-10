import { type BlockRef, ChainError, type StateSource } from "../chain/source.ts"
import type { StateRepository } from "../db/state-repository.ts"
import {
  type HeadContext,
  runtimeIdentity,
  type StagedRollback,
} from "../db/state-types.ts"
import type { LoadedInvariant } from "../invariants/definition.ts"
import { InvariantRunner } from "../invariants/runner.ts"
import type { HeadRun } from "./head-buffer.ts"
import { downloadGeneration } from "./snapshot.ts"
import { StateStore } from "./state-store.ts"
import { TargetAncestry } from "./synchronizer.ts"
import { prepareStorage } from "./transition.ts"

type Prepared = ReturnType<InvariantRunner["prepare"]>
const emptyWatch = { keys: [], mainTriePrefixes: [] }

function descriptors(prepared: Prepared) {
  const { installed, execution } = prepared.runtime
  return execution && runtimeIdentity(execution) !== runtimeIdentity(installed)
    ? [installed, execution]
    : [installed]
}

function context(block: BlockRef, prepared: Prepared): HeadContext {
  return {
    block,
    watch: prepared.watch,
    runtimes: descriptors(prepared).map(runtimeIdentity),
  }
}

/** Stage a complete pinned generation and reverse path. SQLite activation is the publication boundary. */
export async function prepareColdStart(
  repo: StateRepository,
  source: StateSource,
  run: HeadRun,
  checks: readonly LoadedInvariant[],
  batchSize: number,
) {
  const expected = repo.readCheckpoint()
  if (expected.active)
    throw new Error("Cold start requires an empty checkpoint")
  const { pin } = run
  const best = pin.block
  const finalized = source.getFinalizedHead()
  const ancestry = new TargetAncestry(best, source, pin.signal)
  if (!(await ancestry.contains(finalized)))
    throw new ChainError(
      "incomplete",
      "Selected best does not descend from reported finality",
    )
  const planning = new InvariantRunner(new StateStore(), checks)
  let declared: Prepared
  try {
    declared = await planning.prepareAt(repo.genesis, pin, emptyWatch)
  } finally {
    planning.dispose()
  }
  const generation = await downloadGeneration(
    repo,
    pin,
    declared.watch,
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
    const current = new InvariantRunner(raw, checks)
    runner = current
    const prepared = current.prepare(declared.runtime, emptyWatch)
    const head = context(best, prepared)
    const metadata = descriptors(prepared)
    let edge: Omit<StagedRollback, "observations"> | undefined
    if (best.hash !== finalized.hash) {
      edge = await source.withBlock(
        finalized.hash,
        pin.signal,
        async (base) => {
          const prior = await current.prepareAt(repo.genesis, base, emptyWatch)
          const undo = await prepareStorage(
            source,
            base,
            head,
            prior.watch,
            raw,
            0,
            true,
          )
          metadata.push(...descriptors(prior))
          return {
            from: context(base.block, prior),
            to: best,
            undo,
            kind:
              best.parentHash === base.block.hash
                ? ("direct" as const)
                : ("net" as const),
          }
        },
      )
    }
    const latest = source.getFinalizedHead()
    if (latest.hash !== finalized.hash) {
      const compatible =
        latest.number > best.number
          ? await new TargetAncestry(latest, source, pin.signal).contains(best)
          : latest.number > finalized.number &&
            (await ancestry.contains(latest))
      if (!compatible)
        throw new ChainError(
          "incomplete",
          "Finality changed branches during snapshot preparation",
        )
    }
    return () => {
      try {
        run.check()
        const { results, observations } = current.settle(
          prepared,
          { blockHash: best.hash, covered: declared.watch },
          [],
          {
            observedAt: run.head.observedAt,
            blockNumber: best.number,
            continuous: false,
            previous: new Map(),
          },
        )
        // No migration observation was sampled at a historical finalized baseline.
        const activationPath = edge
          ? [
              {
                ...edge,
                observations: observations.map(({ id }) => ({
                  id,
                  observation: null,
                })),
              },
            ]
          : []
        run.check()
        if (source.getFinalizedHead().hash !== latest.hash)
          throw new ChainError(
            "incomplete",
            "Finality changed before activation",
          )
        const checkpoint = repo.activateGeneration({
          expected,
          generation,
          best: head,
          finalized,
          changes: [],
          path: activationPath,
          metadata,
          results,
          observations,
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
