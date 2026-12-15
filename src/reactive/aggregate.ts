import { createAtom } from "mobx"
import type { Hex } from "../chain/source.ts"
import { type Collection, observeEntries, projectEntry } from "./collection.ts"
import {
  type Attempt,
  attempt,
  sameAttempt,
  TracedValue,
  unwrap,
} from "./computed.ts"
import { type Dependency, operator } from "./provenance.ts"

export type Reducer<K, V, C, A> = {
  readonly initial: () => A
  readonly project: (value: V, key: K) => C
  readonly add: (total: A, contribution: C) => A
  readonly remove: (total: A, contribution: C) => A
}

type Contribution<C> = { readonly value: C }
const unchanged = <C>(
  left: Contribution<C> | undefined,
  right: Contribution<C> | undefined,
) => (left && right ? Object.is(left.value, right.value) : left === right)

export function sum<K, V>(
  input: Collection<K, V>,
  name: string,
  project: (value: V, key: K) => bigint,
) {
  return reduceIncremental(input, name, {
    initial: () => 0n,
    project,
    add: (total, value) => total + value,
    remove: (total, value) => total - value,
  })
}

export function count<K, V>(
  input: Collection<K, V>,
  name: string,
  test?: (value: V, key: K) => boolean,
) {
  return aggregate(
    input,
    name,
    (id) => {
      if (!input.source.has(id)) return undefined
      if (test && !projectEntry(input, id, test)) return undefined
      return { value: 1 }
    },
    () => 0,
    (total, value) => total + value,
    (total, value) => total - value,
  )
}

export function reduceIncremental<K, V, C, A>(
  input: Collection<K, V>,
  name: string,
  reducer: Reducer<K, V, C, A>,
) {
  return aggregate(
    input,
    name,
    (id) => {
      if (!input.source.has(id)) return undefined
      return { value: projectEntry(input, id, reducer.project) }
    },
    reducer.initial,
    reducer.add,
    reducer.remove,
  )
}

function aggregate<K, V, C, A>(
  input: Collection<K, V>,
  name: string,
  project: (id: Hex) => Contribution<C> | undefined,
  initial: () => A,
  add: (total: A, value: C) => A,
  remove: (total: A, value: C) => A,
): TracedValue<A> {
  const { scope, source } = input
  const { work } = scope
  const owner = operator(scope)
  const contributions = new Map<Hex, Contribution<C>>()
  const failures = new Map<Hex, Attempt<never>>()
  const pending = new Map<
    Hex,
    Attempt<Contribution<C> | undefined> | undefined
  >()
  const node: Dependency = {
    name,
    operator: owner,
    *links() {
      yield source.membership
      for (const { node } of slots.values()) yield node
    },
  }
  const atom = createAtom(
    name,
    () => {
      work.counters.atoms++
    },
    () => {
      work.counters.atoms--
    },
  )
  let total: Attempt<A> | undefined
  let published: Attempt<A> = {
    ok: false,
    error: new Error("Aggregate is not settled"),
  }
  const flush = () => {
    const removed: Contribution<C>[] = []
    const added: Contribution<C>[] = []
    let changed = total === undefined
    for (const [id, result] of pending) {
      const formerFailure = failures.get(id)
      if (result && !result.ok) {
        failures.set(id, result)
        changed ||= !sameAttempt(formerFailure, result)
      } else {
        changed = failures.delete(id) || changed
      }
      const before = contributions.get(id)
      const after = result?.ok ? result.value : undefined
      if (unchanged(before, after)) continue
      changed = true
      if (before) removed.push(before)
      if (after) {
        contributions.set(id, after)
        added.push(after)
      } else contributions.delete(id)
    }
    pending.clear()
    if (!changed) return
    const last = total
    total = attempt(() => {
      if (!last?.ok) {
        let accumulator = initial()
        for (const { value } of contributions.values())
          accumulator = add(accumulator, value)
        return accumulator
      }
      let accumulator = last.value
      for (const { value } of removed) accumulator = remove(accumulator, value)
      for (const { value } of added) accumulator = add(accumulator, value)
      return accumulator
    })
    work.counters.aggregateUpdates++
    const next = failures.values().next().value ?? total
    if (sameAttempt(published, next)) return
    published = next
    atom.reportChanged()
  }
  scope.own(() => {
    work.cancelPublication(flush)
    contributions.clear()
    failures.clear()
    pending.clear()
  })
  const slots = observeEntries(input, name, owner, project, (id, result) => {
    pending.set(id, result)
    work.publish(scope, flush)
  })
  work.publish(scope, flush)
  return new TracedValue(scope, node, () => {
    atom.reportObserved()
    return unwrap(published)
  })
}
