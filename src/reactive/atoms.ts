import { createAtom } from "mobx"
import type { Dependency } from "./provenance.ts"
import type { WorkQueue } from "./scope.ts"

const noState = Symbol("uninitialized reactive state")

type Cell<T> = {
  readonly node: Dependency
  readonly atom: ReturnType<typeof createAtom>
  state: T | typeof noState
}

export class AtomTable<K, T = never> {
  readonly #cells = new Map<K, Cell<T>>()

  constructor(
    private readonly work: WorkQueue,
    private readonly onSizeChange?: (size: number, delta: 1 | -1) => void,
  ) {}

  observe(key: K, node: () => Dependency, subscribe?: () => () => void): void {
    this.#cell(key, node, subscribe).atom.reportObserved()
  }

  read(key: K, node: () => Dependency, load: () => T): T {
    const cell = this.#cell(key, node)
    const observed = cell.atom.reportObserved()
    if (cell.state !== noState) return cell.state
    const value = load()
    if (observed) cell.state = value
    return value
  }

  changed(key: K): void {
    const cell = this.#cells.get(key)
    if (cell) this.#invalidate(cell)
  }

  changedAll(): void {
    for (const cell of this.#cells.values()) this.#invalidate(cell)
  }

  #invalidate(cell: Cell<T>): void {
    cell.state = noState
    cell.atom.reportChanged()
  }

  #cell(key: K, node: () => Dependency, subscribe?: () => () => void): Cell<T> {
    const cell = this.#cells.get(key) ?? this.#create(key, node(), subscribe)
    this.work.trace.read(cell.node)
    return cell
  }

  #create(key: K, node: Dependency, subscribe?: () => () => void): Cell<T> {
    const counters = this.work.counters
    let stop: (() => void) | undefined
    const atom = createAtom(
      node.name,
      () => {
        this.#cells.set(key, cell)
        counters.atoms++
        this.onSizeChange?.(this.#cells.size, 1)
        stop = subscribe?.()
      },
      () => {
        if (this.#cells.get(key) !== cell) return
        this.#cells.delete(key)
        counters.atoms--
        this.onSizeChange?.(this.#cells.size, -1)
        stop?.()
      },
    )
    const cell: Cell<T> = { atom, node, state: noState }
    return cell
  }
}
