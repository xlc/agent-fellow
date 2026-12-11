import { createAtom } from "mobx"
import type { Hex } from "../chain/source.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { TracedValue } from "./computed.ts"
import { type RawRowListener, watchRawRows } from "./raw-rows.ts"
import type { Scope } from "./scope.ts"

/** A pure row contribution needs the two raw versions for each change and one scalar accumulator. */
export function sumValues(
  scope: Scope,
  name: string,
  prefix: StoragePrefix,
  decode: (bytes: Uint8Array, key: Hex) => bigint,
  raw: StateStore,
  listeners: Set<RawRowListener>,
) {
  const { work } = scope
  const atom = createAtom(name)
  let total = 0n
  let invalid = 0
  watchRawRows(scope, prefix, raw, listeners, (visitRows) => {
    const prior = total
    const errors = invalid
    visitRows((key, bytes, adding) => {
      work.counters.decodes++
      work.counters.projections++
      try {
        const amount = decode(bytes, key)
        total = adding ? total + amount : total - amount
      } catch {
        invalid += adding ? 1 : -1
      }
    })
    work.counters.aggregateUpdates++
    if (prior !== total || errors !== invalid) atom.reportChanged()
  })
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
