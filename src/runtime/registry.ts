import { StorageCodecs } from "../chain/codecs.ts"
import { assetHubGenesis } from "../chain/polkadot-genesis.ts"
import { checkSignal } from "../chain/rpc.ts"
import {
  ChainError,
  type Hex,
  type PinnedBlock,
  type WatchPlan,
} from "../chain/source.ts"
import { normalizeWatch } from "../chain/storage-source.ts"
import type {
  Declaration,
  LoadedInvariant,
  RuntimeContext,
} from "../invariants/definition.ts"
import { type CheckOutcome, checkOutcomeSchema } from "../types.ts"
export type Unavailable = Exclude<CheckOutcome, { kind: "evaluated" }>
export type InvariantPlan = Declaration | Unavailable
export const executionFailure = {
  kind: "execution-error",
  message: "Invariant execution failed",
} as const
function supportsChain({ definition }: LoadedInvariant, genesis: Hex) {
  return definition.chains?.includes(genesis) ?? true
}

function watchesChildTries(watch: WatchPlan): boolean {
  return (
    Boolean(watch.childTriePrefixes?.length) ||
    watch.keys.some(({ childTrie }) => childTrie !== null)
  )
}

function declare(
  check: LoadedInvariant,
  runtime: RuntimeContext,
  codecs: StorageCodecs,
  allowChildTries: boolean,
): InvariantPlan {
  if (!supportsChain(check, runtime.genesis))
    return {
      kind: "unsupported",
      reason: "Invariant does not support this chain",
    }
  try {
    const plan = check.definition.declare(runtime, codecs)
    if ("select" in plan) {
      if (
        !allowChildTries &&
        (watchesChildTries(plan.controls) || watchesChildTries(plan.data))
      )
        return {
          kind: "unsupported",
          reason: "Child trie monitoring is disabled",
        }
      return {
        ...plan,
        controls: normalizeWatch(plan.controls),
        data: normalizeWatch(plan.data),
      }
    }
    const outcome = checkOutcomeSchema.parse(plan)
    return outcome.kind === "unsupported" ? outcome : executionFailure
  } catch (error) {
    return error instanceof ChainError && error.kind === "unsupported"
      ? { kind: "unsupported", reason: error.message }
      : executionFailure
  }
}

/** Declarations and codecs survive reconstruction of the reactive cache. */
export class InvariantRegistry {
  readonly #codecs = new StorageCodecs()
  constructor(readonly checks: readonly LoadedInvariant[]) {}
  async prepareAt(
    genesis: Hex,
    pin: PinnedBlock,
    previous: WatchPlan = { keys: [], mainTriePrefixes: [] },
  ) {
    const installed = await pin.runtime()
    let execution: RuntimeContext["execution"] = null
    if (
      this.checks.some(
        (check) =>
          check.definition.needsExecutionRuntime &&
          supportsChain(check, genesis),
      )
    ) {
      try {
        execution = await pin.executionRuntime()
      } catch (error) {
        if (!(error instanceof ChainError && error.kind === "unavailable"))
          throw error
      }
    }
    checkSignal(pin.signal)
    if (
      installed.blockHash !== pin.block.hash ||
      (execution && execution.blockHash !== pin.block.parentHash)
    )
      throw new ChainError(
        "incomplete",
        "Runtime descriptor belongs to a different block",
      )
    return this.prepare({ genesis, installed, execution }, previous)
  }

  /** Identify all raw watches before the monitor fetches changes or mutates live state. */
  prepare(runtime: RuntimeContext, previous: WatchPlan) {
    const allowChildTries = runtime.genesis === assetHubGenesis
    const checks = this.checks.map((check) => ({
      check,
      plan: declare(check, runtime, this.#codecs, allowChildTries),
    }))
    const retained = allowChildTries
      ? previous
      : {
          keys: previous.keys.filter(({ childTrie }) => childTrie === null),
          mainTriePrefixes: previous.mainTriePrefixes,
        }
    const watches = checks.flatMap(({ plan }) =>
      "select" in plan ? [plan.controls, plan.data] : [retained],
    )
    const watch = normalizeWatch({
      keys: watches.flatMap((w) => w.keys),
      mainTriePrefixes: watches.flatMap((w) => w.mainTriePrefixes),
      childTriePrefixes: watches.flatMap((w) => w.childTriePrefixes ?? []),
    })
    return { runtime, checks, watch, registry: this }
  }
}
export type PreparedInvariants = ReturnType<InvariantRegistry["prepare"]>
