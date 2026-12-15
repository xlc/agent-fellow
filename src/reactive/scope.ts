import { autorun, createAtom, runInAction } from "mobx"
import { Provenance } from "./provenance.ts"

export class SettlementFailure extends Error {
  constructor(
    readonly kind: "cycle" | "nonconverging" | "transition",
    options?: ErrorOptions,
  ) {
    super(`Reactive settlement failed (${kind})`, options)
    this.name = "SettlementFailure"
  }
}

type WorkCounters = {
  decodes: number
  projections: number
  membershipEdits: number
  aggregateUpdates: number
  atoms: number
  decodedViews: number
  slots: number
}

type JobKey = symbol | (() => void)

type Job = { scope: Scope; run: () => void }

export class WorkQueue {
  readonly trace = new Provenance()
  readonly counters: WorkCounters = {
    decodes: 0,
    projections: 0,
    membershipEdits: 0,
    aggregateUpdates: 0,
    atoms: 0,
    decodedViews: 0,
    slots: 0,
  }
  readonly #phase = createAtom("settlement results")
  readonly #collections = new Map<JobKey, Job>()
  readonly #publish = new Map<JobKey, Job>()
  readonly #results = new Map<JobKey, Job>()
  #failure: SettlementFailure | undefined
  #releaseObserver: (() => void) | undefined
  #actionReleased = false
  #rawBatchClaimed = false
  phase: "idle" | "installing" | "preflight" | "raw-projection" = "idle"

  constructor(private readonly maxRunsPerJob = 128) {
    if (!Number.isSafeInteger(maxRunsPerJob) || maxRunsPerJob < 1)
      throw new RangeError("Invalid settlement limit")
  }

  get size(): number {
    return this.#collections.size + this.#publish.size + this.#results.size
  }

  open(): void {
    this.check()
    this.#actionReleased = false
    this.#rawBatchClaimed = false
    this.#releaseObserver ??= autorun(() => {
      this.#phase.reportObserved()
      this.#actionReleased = true
    })
    // Mark the observer itself dirty before MobX can refresh its computed dependency.
    this.#phase.reportChanged()
  }

  fail(error: SettlementFailure): void {
    this.#failure ??= error
  }

  check(): void {
    if (this.#failure) throw this.#failure
  }

  assertInstalling(): void {
    if (this.phase !== "installing")
      throw new Error("Install state inside a reactive transition")
  }

  projectRaw(project: () => void): void {
    this.phase = "raw-projection"
    try {
      project()
    } finally {
      this.phase = "idle"
    }
  }

  claimRawBatch(): void {
    this.assertInstalling()
    if (this.#rawBatchClaimed) {
      const error = new SettlementFailure("transition", {
        cause: new Error("Apply one net raw batch per transition"),
      })
      this.fail(error)
      throw error
    }
    this.#rawBatchClaimed = true
  }

  watch(
    scope: Scope,
    name: string,
    lane: "collection" | "result",
    read: () => void,
    error: (cause: unknown) => void,
  ): () => void {
    const queue = lane === "collection" ? this.#collections : this.#results
    let active = true
    const key = Symbol(name)
    const dispose = autorun(
      () => {
        if (lane === "result") this.#phase.reportObserved()
        read()
      },
      {
        name,
        scheduler: (run) => {
          queue.set(key, {
            scope,
            run: () => {
              if (active) run()
            },
          })
        },
        onError: error,
      },
    )
    return () => {
      active = false
      queue.delete(key)
      dispose()
    }
  }

  publish(scope: Scope, flush: () => void): void {
    if (scope.active) this.#publish.set(flush, { scope, run: flush })
  }

  cancelPublication(flush: () => void): void {
    this.#publish.delete(flush)
  }

  drain(): void {
    // An enclosing batch can hold all of MobX's callbacks past our own action.
    if (!this.#actionReleased) {
      throw new SettlementFailure("transition", {
        cause: new Error("Settlement must own the outer MobX action"),
      })
    }
    const runs = new Map<JobKey, number>()
    const batch = (queue: Map<JobKey, Job>) => {
      const ready = [...queue]
      queue.clear()
      for (const [key, job] of ready) {
        this.check()
        if (!job.scope.active) continue
        const count = (runs.get(key) ?? 0) + 1
        if (count > this.maxRunsPerJob) {
          job.scope.reject("nonconverging")
          continue
        }
        runs.set(key, count)
        job.run()
      }
    }
    while (this.#collections.size || this.#publish.size) {
      batch(this.#collections)
      if (this.#publish.size) runInAction(() => batch(this.#publish))
    }
    // Conditional dependencies can change direction within a batch. Check the settled graph.
    this.trace.checkCycles()
    this.check()
    batch(this.#results)
    this.trace.checkCycles()
    this.check()
    if (this.size > 0) throw new SettlementFailure("transition")
  }

  dispose(): void {
    this.#releaseObserver?.()
    this.trace.discardPendingLinks()
  }
}

export class Scope {
  #disposers: (() => void)[] = []
  readonly #lifetime = createAtom("scope lifetime")
  #active = true
  #failure?: SettlementFailure

  constructor(
    readonly work: WorkQueue,
    readonly kind: "control" | "branch",
    private readonly requireCoverage: () => void,
  ) {}

  get active(): boolean {
    return this.#active
  }

  get failure() {
    return this.#failure
  }

  reject(kind: "cycle" | "nonconverging") {
    if (!this.#active) return
    const error = new SettlementFailure(kind)
    if (this.kind !== "branch") throw error
    this.#failure = error
    this.dispose()
  }

  assertActive(): void {
    if (!this.#active) throw new Error("Reactive scope has been disposed")
  }

  assertReadable(): void {
    this.assertActive()
    const { phase } = this.work
    if (
      phase === "installing" ||
      phase === "raw-projection" ||
      (phase === "preflight" && this.kind === "branch")
    ) {
      throw new Error("Reactive reads must wait for their settlement phase")
    }
    if (this.kind === "control") this.requireCoverage()
    this.#lifetime.reportObserved()
  }

  assertBuilding(): void {
    this.assertActive()
    if (this.kind !== "branch" || this.work.phase !== "preflight") {
      throw new Error("Build collection operators during branch preflight")
    }
  }

  own(dispose: () => void): void {
    this.assertActive()
    this.#disposers.push(dispose)
  }

  dispose(): void {
    if (!this.#active) return
    runInAction(() => {
      this.#active = false
      const disposers = this.#disposers
      this.#disposers = []
      for (const dispose of disposers) dispose()
      this.#lifetime.reportChanged()
    })
  }
}
