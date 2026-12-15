import type { Hex } from "../chain/source.ts"
import { count, type Reducer, reduceIncremental, sum } from "./aggregate.ts"
import { AtomTable } from "./atoms.ts"
import {
  type Attempt,
  attempt,
  sameAttempt,
  unwrap,
  type Value,
} from "./computed.ts"
import {
  type Dependency,
  Derivation,
  type Operator,
  operator,
} from "./provenance.ts"
import type { Scope } from "./scope.ts"

export interface ReactiveMap<K, V> {
  get(key: K): V | undefined
  has(key: K): boolean
  keys(): Iterable<K>
  entries(): Iterable<[K, V]>
  map<U>(name: string, project: (value: V, key: K) => U): ReactiveMap<K, U>
  filter(name: string, test: (value: V, key: K) => boolean): ReactiveMap<K, V>
  sum(name: string, project: (value: V, key: K) => bigint): Value<bigint>
  count(name: string, test?: (value: V, key: K) => boolean): Value<number>
  reduceIncremental<C, A>(name: string, reducer: Reducer<K, V, C, A>): Value<A>
}

type MemberListener = (id: Hex, active: boolean) => void
type CollectionSource<K, V> = {
  readonly membership: Dependency
  presenceDependency(id: Hex): Dependency
  encode(key: K): Hex
  key(id: Hex): K
  has(id: Hex): boolean
  read(id: Hex): V
  ids(): Iterable<Hex>
  subscribe(listener: MemberListener): () => void
}

export class Collection<K, V> implements ReactiveMap<K, V> {
  constructor(
    readonly scope: Scope,
    readonly source: CollectionSource<K, V>,
  ) {}

  get(key: K): V | undefined {
    this.scope.assertReadable()
    const id = this.source.encode(key)
    return this.source.has(id) ? this.source.read(id) : undefined
  }

  has(key: K): boolean {
    this.scope.assertReadable()
    return this.source.has(this.source.encode(key))
  }

  *keys(): Iterable<K> {
    for (const id of this.#presentIds()) yield this.source.key(id)
  }

  *entries(): Iterable<[K, V]> {
    for (const id of this.#presentIds())
      yield [this.source.key(id), this.source.read(id)]
  }

  *#presentIds() {
    this.scope.assertReadable()
    for (const id of this.source.ids()) {
      if (this.source.has(id)) yield id
    }
  }

  map<U>(name: string, project: (value: V, key: K) => U): Collection<K, U> {
    return derived(this, name, false, (id) => {
      if (!this.source.has(id)) return undefined
      return { value: attempt(() => projectEntry(this, id, project)) }
    })
  }

  filter(name: string, test: (value: V, key: K) => boolean): Collection<K, V> {
    const select = (value: V, key: K): PresentRow<V> | undefined =>
      test(value, key) ? { value: { ok: true, value } } : undefined
    return derived(this, name, true, (id) =>
      this.source.has(id) ? projectEntry(this, id, select) : undefined,
    )
  }

  sum(name: string, project: (value: V, key: K) => bigint) {
    return sum(this, name, project)
  }
  count(name: string, test?: (value: V, key: K) => boolean) {
    return count(this, name, test)
  }
  reduceIncremental<C, A>(name: string, reducer: Reducer<K, V, C, A>) {
    return reduceIncremental(this, name, reducer)
  }
}

export function projectEntry<K, V, U>(
  input: Collection<K, V>,
  id: Hex,
  project: (value: V, key: K) => U,
): U {
  const value = input.source.read(id)
  const key = input.source.key(id)
  input.scope.work.counters.projections++
  return project(value, key)
}

type EntrySlot = { readonly node: Derivation; dispose(): void }

/** Maintain one tracked job per candidate, including an entry with unknown membership. */
export function observeEntries<K, V, T>(
  input: Collection<K, V>,
  name: string,
  owner: Operator,
  evaluate: (id: Hex) => T,
  stage: (id: Hex, result: Attempt<T> | undefined) => void,
): ReadonlyMap<Hex, EntrySlot> {
  const { scope, source } = input
  scope.assertBuilding()
  const { work } = scope
  const slots = new Map<Hex, EntrySlot>()
  const upstream = source.membership.operator
  if (upstream) work.trace.link(owner, upstream)
  let releaseSource: (() => void) | undefined
  scope.own(() => {
    releaseSource?.()
    for (const slot of slots.values()) slot.dispose()
    owner.dependencies.clear()
  })
  releaseSource = source.subscribe((id, active) => {
    if (!active) {
      slots.get(id)?.dispose()
      stage(id, undefined)
      return
    }
    if (slots.has(id)) return
    const node = new Derivation(`${name} ${id}`, owner)
    const emit = (result: Attempt<T>) => {
      if (slots.get(id)?.node === node) stage(id, result)
    }
    const stop = work.watch(
      scope,
      node.name,
      "collection",
      () => {
        emit(attempt(() => work.trace.track(node, () => evaluate(id))))
      },
      (error) => emit({ ok: false, error }),
    )
    slots.set(id, {
      node,
      dispose() {
        stop()
        work.trace.clear(node)
        slots.delete(id)
        work.counters.slots--
      },
    })
    work.counters.slots++
  })
  return slots
}

type PresentRow<T> = { readonly value: Attempt<T> }
type Row<T> = PresentRow<T> | { readonly error: unknown }

function samePresence<T>(
  before: Row<T> | undefined,
  after: Row<T> | undefined,
) {
  if (!before || !after) return before === after
  if ("error" in before)
    return "error" in after && Object.is(before.error, after.error)
  return "value" in after
}

function derived<K, V, U>(
  input: Collection<K, V>,
  name: string,
  filters: boolean,
  evaluate: (id: Hex) => PresentRow<U> | undefined,
): Collection<K, U> {
  const { scope, source } = input
  const { work } = scope
  const owner = operator(scope)
  const rows = new Map<Hex, Row<U>>()
  const pending = new Map<Hex, Row<U> | undefined>()
  const listeners = new Set<MemberListener>()
  const all = new AtomTable<"members">(work)
  const has = new AtomTable<Hex>(work)
  const values = new AtomTable<Hex>(work)
  const membership: Dependency = {
    name: `${name} members`,
    operator: owner,
    *links() {
      yield source.membership
      if (filters) for (const { node } of slots.values()) yield node
    },
  }
  const point = (id: Hex, field: string): Dependency => ({
    name: `${name} ${field} ${id}`,
    operator: owner,
    *links() {
      const slot = slots.get(id)
      if (slot && (filters || field === "value")) yield slot.node
      else yield source.presenceDependency(id)
    },
  })
  const flush = () => {
    for (const [id, row] of pending) {
      const previous = rows.get(id)
      if (row) rows.set(id, row)
      else rows.delete(id)
      if (!samePresence(previous, row)) {
        has.changed(id)
        work.counters.membershipEdits++
      }
      if (Boolean(previous) !== Boolean(row)) {
        all.changed("members")
        for (const notify of listeners) notify(id, row !== undefined)
      }
      const old = previous && "value" in previous ? previous.value : undefined
      const next = row && "value" in row ? row.value : undefined
      if (!sameAttempt(old, next)) values.changed(id)
    }
    pending.clear()
  }
  scope.own(() => {
    work.cancelPublication(flush)
    listeners.clear()
    rows.clear()
    pending.clear()
  })
  const slots = observeEntries(input, name, owner, evaluate, (id, result) => {
    pending.set(
      id,
      result && (result.ok ? result.value : { error: result.error }),
    )
    work.publish(scope, flush)
  })
  return new Collection(scope, {
    membership,
    presenceDependency: (id) => point(id, "presence"),
    encode: source.encode,
    key: source.key,
    has(id) {
      has.observe(id, () => point(id, "presence"))
      const row = rows.get(id)
      if (row && "error" in row) throw row.error
      return row !== undefined
    },
    read(id) {
      values.observe(id, () => point(id, "value"))
      const row = rows.get(id)
      if (!row || !("value" in row))
        throw new Error("Collection entry is unavailable")
      return unwrap(row.value)
    },
    ids() {
      all.observe("members", () => membership)
      return rows.keys()
    },
    subscribe(listener) {
      for (const id of rows.keys()) listener(id, true)
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
}
