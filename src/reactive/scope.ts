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

export type WorkCounters = {
  decodes: number
  projections: number
  membershipEdits: number
  aggregateUpdates: number
  atoms: number
  decodedViews: number
  slots: number
}

type JobKey = symbol | (() => void)

export class WorkQueue {
  readonly trace = new Provenance(() =>
    this.fail(new SettlementFailure("cycle")),
  )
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
  readonly #collections = new Map<JobKey, () => void>()
  readonly #publish = new Map<JobKey, () => void>()
  readonly #results = new Map<JobKey, () => void>()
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
          queue.set(key, () => {
            if (active) run()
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
    if (scope.active)
      this.#publish.set(flush, () => {
        if (scope.active) flush()
      })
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
    const batch = (queue: Map<JobKey, () => void>) => {
      const ready = [...queue]
      queue.clear()
      for (const [key, work] of ready) {
        this.check()
        const count = (runs.get(key) ?? 0) + 1
        if (count > this.maxRunsPerJob)
          throw new SettlementFailure("nonconverging")
        runs.set(key, count)
        work()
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
  readonly #disposers = new Set<() => void>()
  readonly #lifetime = createAtom("scope lifetime")
  #active = true

  constructor(
    readonly work: WorkQueue,
    readonly kind: "control" | "branch",
    private readonly requireCoverage: () => void,
  ) {}

  get active(): boolean {
    return this.#active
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

  own(dispose: () => void): () => void {
    this.assertActive()
    const release = () => {
      if (this.#disposers.delete(release)) dispose()
    }
    this.#disposers.add(release)
    return release
  }

  dispose(): void {
    if (!this.#active) return
    runInAction(() => {
      this.#active = false
      for (const release of this.#disposers) release()
      this.#lifetime.reportChanged()
    })
  }
}
