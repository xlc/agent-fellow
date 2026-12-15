import { computed, createAtom, runInAction } from "mobx"
import type { Hex, WatchPlan } from "../chain/source.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { WatchCoverage } from "../monitor/watch-coverage.ts"
import { type CheckOutcome, checkOutcomeSchema } from "../types.ts"
import { namedComputed, type TracedValue, type Value } from "./computed.ts"
import type { Input } from "./provenance.ts"
import { Scope, SettlementFailure, WorkQueue } from "./scope.ts"
import {
  type BranchStorage,
  type ControlStorage,
  StorageViews,
} from "./storage.ts"

export type VerifiedCoverage = {
  readonly blockHash: Hex
  readonly covered: WatchPlan
}

type StorageContext<T> = {
  readonly scope: Scope
  readonly storage: T
  computed<U>(name: string, evaluate: () => U): TracedValue<U>
  dispose(): void
}

export type Settlement<T> =
  | {
      readonly kind: "settled"
      readonly value: T
      readonly blockHash: Hex
      readonly outcomes: ReadonlyMap<string, CheckOutcome>
    }
  | { readonly kind: "shared-failure"; readonly error: SettlementFailure }

export class ReactiveSdk {
  readonly #work: WorkQueue
  readonly #storage: StorageViews
  readonly #scopes = new Map<Scope, () => void>()
  readonly #results = new Map<string, CheckOutcome | undefined>()
  readonly #failed = new Map<string, CheckOutcome>()
  #coverage: WatchCoverage | undefined
  #settling = false
  #disposed = false

  constructor(
    readonly raw: StateStore,
    options?: { readonly maxRunsPerJob?: number },
  ) {
    this.#work = new WorkQueue(options?.maxRunsPerJob)
    this.#storage = new StorageViews(raw, this.#work)
  }

  get counters() {
    return {
      ...this.#work.counters,
      rawReads: this.raw.reads,
      prefixScans: this.raw.prefixScans,
      rawMembershipEdits: this.raw.prefixMembershipEdits,
      activePrefixes: this.raw.prefixCount,
      queuedJobs: this.#work.size,
    }
  }

  control(watch: WatchPlan): StorageContext<ControlStorage> {
    return this.#context(watch, "control")
  }

  branch(watch: WatchPlan): StorageContext<BranchStorage> {
    return this.#context(watch, "branch")
  }

  #context(
    watch: WatchPlan,
    kind: "control" | "branch",
  ): StorageContext<BranchStorage> {
    if (this.#disposed || this.#work.phase !== "preflight") {
      throw new Error("Storage scopes are created during transition preflight")
    }
    const declaration = new WatchCoverage(watch)
    let verified: WatchCoverage | undefined
    const requireCoverage = () => {
      const target = this.#coverage
      if (target && target === verified) return
      if (!target?.covers(declaration)) {
        const error = new SettlementFailure("transition", {
          cause: new Error("Storage coverage is incomplete"),
        })
        this.#work.fail(error)
        throw error
      }
      verified = target
    }
    requireCoverage()
    const scope = new Scope(this.#work, kind, requireCoverage)
    this.#scopes.set(scope, requireCoverage)
    scope.own(() => this.#scopes.delete(scope))
    return {
      scope,
      storage: this.#storage.bind(scope, declaration),
      computed: (name, evaluate) => namedComputed(scope, name, evaluate),
      dispose: () => scope.dispose(),
    }
  }

  input<T>(
    kind: Extract<Input, { name: string }>["kind"],
    name: string,
    initial: T,
  ): Value<T> & { set(value: T): void } {
    const node = { name, input: { kind, name } }
    const atom = createAtom(
      name,
      () => {
        this.#work.counters.atoms++
      },
      () => {
        this.#work.counters.atoms--
      },
    )
    let current = initial
    return {
      get: () => {
        if (this.#work.phase === "raw-projection")
          throw new Error("Raw storage projections cannot read reactive inputs")
        if (kind === "block" && this.#work.phase !== "idle")
          throw new Error("Selectors cannot read block inputs")
        this.#work.trace.read(node)
        atom.reportObserved()
        return current
      },
      set: (value) => {
        this.#work.assertInstalling()
        if (Object.is(current, value)) return
        current = value
        atom.reportChanged()
      },
    }
  }

  observeResult(scope: Scope, id: string, value: Value<CheckOutcome>): void {
    if (scope.work !== this.#work)
      throw new Error("Result requires a branch scope")
    scope.assertBuilding()
    if (this.#results.has(id)) throw new Error(`Duplicate result root: ${id}`)
    const root = computed(() => checkOutcomeSchema.parse(value.get()), {
      name: `outcome ${id}`,
    })
    this.#results.set(id, undefined)
    const stop = this.#work.watch(
      scope,
      `result ${id}`,
      "result",
      () => {
        this.#results.set(id, root.get())
      },
      () => {
        this.#results.set(id, {
          kind: "execution-error",
          message: "Invariant execution failed",
        })
      },
    )
    scope.own(() => {
      stop()
      this.#results.delete(id)
      if (scope.failure)
        this.#failed.set(id, {
          kind: "execution-error",
          message: scope.failure.message,
        })
    })
  }

  /** Install one complete pinned target, replace branches, then return stageable results. */
  settle<T>(
    { blockHash, covered }: VerifiedCoverage,
    apply: () => T,
    preflight: () => void = () => {},
  ): Settlement<T> {
    if (this.#disposed || this.#settling)
      throw new Error("Reactive SDK is unavailable for settlement")
    this.#settling = true
    try {
      const value = runInAction(() => {
        try {
          this.#work.open()
          this.#coverage = new WatchCoverage(covered)
          this.#work.phase = "installing"
          const staged = apply()
          assertSynchronous(staged)
          this.#work.phase = "preflight"
          assertSynchronous(preflight())
          for (const requireCoverage of this.#scopes.values()) requireCoverage()
          this.#work.check()
          return staged
        } catch (error) {
          this.dispose()
          throw error
        } finally {
          this.#work.phase = "idle"
        }
      })
      this.#work.drain()
      const outcomes = new Map(this.#failed)
      this.#failed.clear()
      for (const [id, result] of this.#results) {
        if (!result) throw new Error("Result root did not settle")
        outcomes.set(id, structuredClone(result))
      }
      return { kind: "settled", value, blockHash, outcomes }
    } catch (cause) {
      this.dispose()
      const error =
        cause instanceof SettlementFailure
          ? cause
          : new SettlementFailure("transition", { cause })
      return { kind: "shared-failure", error }
    } finally {
      this.#settling = false
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    runInAction(() => {
      for (const scope of this.#scopes.keys()) scope.dispose()
      this.#storage.dispose()
      this.#work.dispose()
    })
  }
}

function assertSynchronous(value: unknown): void {
  if (
    value !== null &&
    typeof value === "object" &&
    "then" in value &&
    typeof value.then === "function"
  ) {
    throw new Error("Reactive transitions must be synchronous")
  }
}
