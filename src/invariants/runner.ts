import { StorageCodecs } from "../chain/codecs.ts"
import { checkSignal } from "../chain/rpc.ts"
import {
  ChainError,
  type Hex,
  type PinnedBlock,
  type StorageChange,
  type WatchPlan,
} from "../chain/source.ts"
import { normalizeWatch } from "../chain/storage-source.ts"
import {
  type MigrationObservation,
  runtimeIdentity,
  type StagedResult,
} from "../db/state-types.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { WatchCoverage } from "../monitor/watch-coverage.ts"
import type { TracedValue, Value } from "../reactive/computed.ts"
import { ReactiveSdk, type VerifiedCoverage } from "../reactive/settle.ts"
import {
  type CheckOutcome,
  checkOutcomeSchema,
  type JsonValue,
} from "../types.ts"
import type {
  Declaration,
  LoadedInvariant,
  RuntimeContext,
  Selection,
} from "./definition.ts"

type Unavailable = Exclude<CheckOutcome, { kind: "evaluated" }>
type Plan = Declaration | Unavailable
type Sample = {
  blockNumber: number
  observedAt: number
  continuous: boolean
  previous: ReadonlyMap<string, JsonValue>
}
const failed = {
  kind: "execution-error",
  message: "Invariant execution failed",
} as const

class CheckInstance {
  readonly settings
  selector?: TracedValue<Selection>
  branch?: { key: string; scope: ReturnType<ReactiveSdk["branch"]> }
  constructor(
    readonly loaded: LoadedInvariant,
    private readonly sdk: ReactiveSdk,
  ) {
    this.settings = sdk.input(
      "configuration",
      loaded.reference.id,
      loaded.reference,
    )
  }

  declare(runtime: RuntimeContext, codecs: StorageCodecs): Plan {
    try {
      const plan = this.loaded.definition.declare(runtime, codecs)
      if ("select" in plan) {
        return {
          ...plan,
          controls: normalizeWatch(plan.controls),
          data: normalizeWatch(plan.data),
        }
      }
      const outcome = checkOutcomeSchema.parse(plan)
      return outcome.kind === "unsupported" ? outcome : failed
    } catch (error) {
      return error instanceof ChainError && error.kind === "unsupported"
        ? { kind: "unsupported", reason: error.message }
        : failed
    }
  }

  dropBranch() {
    this.branch?.scope.dispose()
    this.branch = undefined
  }

  select(
    plan: Plan,
    runtime: Value<RuntimeContext>,
    sample: Sample,
    observations: MigrationObservation[],
  ): Unavailable | undefined {
    this.selector?.scope.dispose()
    this.selector = undefined
    if (!("select" in plan)) {
      this.dropBranch()
      return plan
    }
    const { id } = this.loaded.definition
    const control = this.sdk.control(plan.controls)
    this.selector = control.computed(`select ${id}`, () => {
      // Declaration already consulted this runtime to choose the raw controls and data.
      runtime.get()
      return plan.select({
        ...sample,
        runtime,
        settings: this.settings,
        storage: control.storage,
        previous: sample.previous.get(id) ?? null,
      })
    })
    try {
      const { observation, ...decision } = this.selector.get()
      if (observation !== undefined)
        observations.push({ id, observation: { state: observation } })
      if (decision.kind !== "run") {
        this.dropBranch()
        const outcome = checkOutcomeSchema.parse(decision)
        return outcome.kind === "unsupported" || outcome.kind === "deferred"
          ? outcome
          : failed
      }
      if (!decision.key) throw new Error("Empty invariant branch key")
      if (this.branch?.key === decision.key) return
      this.dropBranch()
      const scope = this.sdk.branch(plan.data)
      this.branch = { key: decision.key, scope }
      this.sdk.observeResult(scope.scope, id, decision.build(scope))
    } catch {
      this.dropBranch()
      return failed
    }
  }
}

export class InvariantRunner {
  readonly sdk: ReactiveSdk
  readonly #codecs = new StorageCodecs()
  readonly #checks: CheckInstance[]
  #runtime?: Value<RuntimeContext> & { set(value: RuntimeContext): void }
  constructor(raw: StateStore, checks: readonly LoadedInvariant[]) {
    this.sdk = new ReactiveSdk(raw)
    this.#checks = checks.map((check) => new CheckInstance(check, this.sdk))
  }

  async prepareAt(genesis: Hex, pin: PinnedBlock, previous: WatchPlan) {
    const installed = await pin.runtime()
    let execution: RuntimeContext["execution"] = null
    if (
      this.#checks.some(
        (check) => check.loaded.definition.needsExecutionRuntime,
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
    const checks = this.#checks.map((check) => ({
      check,
      plan: check.declare(runtime, this.#codecs),
    }))
    const watches = checks.flatMap(({ plan }) =>
      "select" in plan ? [plan.controls, plan.data] : [previous],
    )
    const watch = normalizeWatch({
      keys: watches.flatMap((w) => w.keys),
      mainTriePrefixes: watches.flatMap((w) => w.mainTriePrefixes),
      childTriePrefixes: watches.flatMap((w) => w.childTriePrefixes ?? []),
    })
    return { runtime, checks, watch }
  }

  selection(id: string) {
    return this.#checks.find((check) => check.loaded.definition.id === id)
      ?.selector
  }

  settle(
    prepared: ReturnType<InvariantRunner["prepare"]>,
    coverage: VerifiedCoverage,
    changes: readonly StorageChange[],
    sample: Sample,
  ) {
    if (
      coverage.blockHash !== prepared.runtime.installed.blockHash ||
      !new WatchCoverage(coverage.covered).covers(
        new WatchCoverage(prepared.watch),
      )
    ) {
      throw new ChainError(
        "incomplete",
        "Verified state does not cover the selected invariant target",
      )
    }
    this.#runtime ??= this.sdk.input(
      "runtime",
      "pinned runtime",
      prepared.runtime,
    )
    const runtime = this.#runtime
    const unavailable = new Map<string, Unavailable>()
    const observations: MigrationObservation[] = []
    const settled = this.sdk.settle(
      coverage,
      () => {
        runtime.set(prepared.runtime)
        return this.sdk.raw.applyTransition(changes)
      },
      () => {
        for (const { check, plan } of prepared.checks) {
          const outcome = check.select(plan, runtime, sample, observations)
          if (outcome) unavailable.set(check.loaded.definition.id, outcome)
        }
      },
    )
    if (settled.kind === "shared-failure") throw settled.error
    const results: StagedResult[] = this.#checks.map((check) => {
      const { id, revision } = check.loaded.definition
      const outcome = unavailable.get(id) ?? settled.outcomes.get(id)
      if (!outcome) throw new Error("Missing settled invariant outcome")
      return {
        checkId: id,
        revision,
        runtime: runtimeIdentity(prepared.runtime.installed),
        branch: check.branch?.key ?? null,
        observedAt: sample.observedAt,
        outcome,
      }
    })
    return { delta: settled.value, results, observations }
  }

  dispose() {
    this.sdk.dispose()
  }
}
