import { createAtom } from "mobx"
import type { StorageChange } from "../chain/source.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { TracedValue } from "./computed.ts"
import type { Scope } from "./scope.ts"

type Listener = (change: StorageChange, previous: Uint8Array | null) => void

/** A pure, value-only contribution needs the two raw versions for each change and one scalar accumulator. */
export function sumValues(
  scope: Scope,
  name: string,
  prefix: StoragePrefix,
  decode: (bytes: Uint8Array) => bigint,
  raw: StateStore,
  listeners: Set<Listener>,
) {
  const { work } = scope
  const atom = createAtom(name)
  let initial = true
  let total = 0n
  let invalid = 0
  const pending: { before: Uint8Array | null; after: Uint8Array | null }[] = []
  function apply(bytes: Uint8Array | null, adding: boolean) {
    if (bytes === null) return
    work.counters.decodes++
    work.counters.projections++
    try {
      const amount = decode(bytes)
      total = adding ? total + amount : total - amount
    } catch {
      invalid += adding ? 1 : -1
    }
  }
  const flush = () => {
    const prior = total
    const errors = invalid
    if (initial) {
      for (const row of raw.scanPrefix(prefix)) apply(row.value, true)
      initial = false
    } else {
      for (const { before, after } of pending) {
        apply(before, false)
        apply(after, true)
      }
    }
    pending.length = 0
    work.counters.aggregateUpdates++
    if (prior !== total || errors !== invalid) atom.reportChanged()
  }
  const notify: Listener = (change, previous) => {
    if (
      change.childTrie !== prefix.childTrie ||
      !change.key.startsWith(prefix.prefix)
    )
      return
    // The caller's decoder can mutate its argument. Keep durable transition and undo bytes private.
    pending.push({
      before: previous?.slice() ?? null,
      after: change.value?.slice() ?? null,
    })
    work.publish(scope, flush)
  }
  listeners.add(notify)
  scope.own(() => {
    listeners.delete(notify)
    work.cancelPublication(flush)
    pending.length = 0
  })
  work.publish(scope, flush)
  return new TracedValue(
    scope,
    { name, input: { kind: "prefix", prefix } },
    () => {
      atom.reportObserved()
      if (invalid) throw new Error("Invalid storage contribution")
      return total
    },
  )
}
