import { createAtom } from "mobx"
import type { Dependency } from "./provenance.ts"
import type { WorkQueue } from "./scope.ts"

export const noState = Symbol("uninitialized reactive state")

type Cell<T> = {
  readonly node: Dependency
  readonly atom: ReturnType<typeof createAtom>
  state: T | typeof noState
}

export class AtomTable<K, T = never> {
  readonly #cells = new Map<K, Cell<T>>()

  constructor(
    private readonly work: WorkQueue,
    private readonly hooks?: {
      readonly cached?: boolean
      start(key: K): void
      stop(key: K): void
    },
  ) {}

  read(key: K, node: () => Dependency, load: () => T): T
  read(key: K, node: () => Dependency): void
  read(key: K, node: () => Dependency, load?: () => T): T | undefined {
    const existing = this.#cells.get(key)
    const cell = existing ?? this.#create(key, node())
    const observed = cell.atom.reportObserved()
    this.work.trace.read(cell.node)
    if (!load) return undefined
    if (cell.state !== noState) return cell.state
    const value = load()
    if (observed) cell.state = value
    return value
  }

  changed(key: K): void {
    const cell = this.#cells.get(key)
    if (!cell) return
    cell.state = noState
    cell.atom.reportChanged()
  }

  #create(key: K, node: Dependency): Cell<T> {
    const counters = this.work.counters
    const atom = createAtom(
      node.name,
      () => {
        this.#cells.set(key, cell)
        counters.atoms++
        if (this.hooks?.cached) counters.decodedViews++
        this.hooks?.start(key)
      },
      () => {
        if (this.#cells.get(key) !== cell) return
        this.#cells.delete(key)
        counters.atoms--
        if (this.hooks?.cached) counters.decodedViews--
        this.hooks?.stop(key)
      },
    )
    const cell: Cell<T> = { atom, node, state: noState }
    return cell
  }
}
