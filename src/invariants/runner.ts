import { ChainError, type StorageChange } from "../chain/source.ts"
import { runtimeIdentity, type StagedResult } from "../db/state-types.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { WatchCoverage } from "../monitor/watch-coverage.ts"
import type { TracedValue, Value } from "../reactive/computed.ts"
import { ReactiveSdk, type VerifiedCoverage } from "../reactive/settle.ts"
import {
  executionFailure,
  type InvariantPlan,
  type InvariantRegistry,
  type PreparedInvariants,
  type Unavailable,
} from "../runtime/registry.ts"
import {
  checkOutcomeSchema,
  type JsonValue,
  jsonValueSchema,
} from "../types.ts"
import type {
  LoadedInvariant,
  RuntimeContext,
  Selection,
} from "./definition.ts"
import { assertionOutcome } from "./expect.ts"

type Sample = {
  blockNumber: number
  observedAt: number
  continuous: boolean
  previous: ReadonlyMap<string, JsonValue>
}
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

  dropBranch() {
    this.branch?.scope.dispose()
  }

  select(
    plan: InvariantPlan,
    runtime: Value<RuntimeContext>,
    sample: Sample,
    observations: Map<string, JsonValue>,
  ): Unavailable | undefined {
    this.selector?.scope.dispose()
    this.selector = undefined
    const { id } = this.loaded.reference
    const previous = sample.previous.get(id)
    // Preserve the last sample for configured checks that defer or fail before recording one.
    if (previous !== undefined) observations.set(id, previous)
    if (!("select" in plan)) {
      this.dropBranch()
      return plan
    }
    const control = this.sdk.control(plan.controls)
    this.selector = control.computed(`select ${id}`, () => {
      // Declaration already consulted this runtime to choose the raw controls and data.
      runtime.get()
      return plan.select({
        ...sample,
        runtime,
        settings: this.settings,
        storage: control.storage,
        previous: previous ?? null,
      })
    })
    try {
      const { observation, ...decision } = this.selector.get()
      if (observation !== undefined)
        observations.set(id, jsonValueSchema.parse(observation))
      if (decision.kind !== "run") {
        this.dropBranch()
        const outcome = checkOutcomeSchema.parse(decision)
        return outcome.kind === "unsupported" || outcome.kind === "deferred"
          ? outcome
          : executionFailure
      }
      if (!decision.key) throw new Error("Empty invariant branch key")
      if (this.branch?.key === decision.key) return
      this.dropBranch()
      const scope = this.sdk.branch(plan.data)
      this.branch = { key: decision.key, scope }
      // Settlement can dispose a failed graph independently of selection.
      scope.scope.own(() => {
        this.branch = undefined
      })
      const result = decision.build(scope)
      this.sdk.observeResult(scope.scope, id, {
        get: () => assertionOutcome(this.loaded.definition.level, result.get()),
      })
    } catch {
      this.dropBranch()
      return executionFailure
    }
  }
}

export class InvariantRunner {
  readonly sdk: ReactiveSdk
  readonly #checks = new Map<LoadedInvariant, CheckInstance>()
  #runtime?: Value<RuntimeContext> & { set(value: RuntimeContext): void }
  constructor(
    raw: StateStore,
    readonly registry: InvariantRegistry,
  ) {
    this.sdk = new ReactiveSdk(raw)
    for (const check of registry.checks)
      this.#checks.set(check, new CheckInstance(check, this.sdk))
  }

  selection(id: string) {
    return this.#checks
      .values()
      .find((check) => check.loaded.reference.id === id)?.selector
  }

  settle(
    prepared: PreparedInvariants,
    coverage: VerifiedCoverage,
    changes: readonly StorageChange[],
    sample: Sample,
  ) {
    if (prepared.registry !== this.registry)
      throw new Error("Invariant plan belongs to a different registry")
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
    const observations = new Map<string, JsonValue>()
    const settled = this.sdk.settle(
      coverage,
      () => {
        runtime.set(prepared.runtime)
        return this.sdk.raw.applyTransition(changes)
      },
      () => {
        for (const { check: loaded, plan } of prepared.checks) {
          const check = this.#checks.get(loaded)
          if (!check) throw new Error("Missing configured invariant")
          const outcome = check.select(plan, runtime, sample, observations)
          if (outcome) unavailable.set(loaded.reference.id, outcome)
        }
      },
    )
    if (settled.kind === "shared-failure") throw settled.error
    const results: StagedResult[] = Array.from(
      this.#checks.values(),
      (check) => {
        const { id } = check.loaded.reference
        const { revision } = check.loaded.definition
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
      },
    )
    return { delta: settled.value, results, observations }
  }

  dispose() {
    this.sdk.dispose()
  }
}
