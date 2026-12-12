import type { Hex } from "../chain/source.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { AtomTable } from "./atoms.ts"
import type { Dependency } from "./provenance.ts"
import { type RawRowListener, watchRawRows } from "./raw-rows.ts"
import type { Scope } from "./scope.ts"

export type Contribution<Group extends string> = readonly [
  group: Group,
  amounts: readonly bigint[],
]

export interface GroupSums<Group extends string = Hex> {
  get(group: Group): readonly bigint[]
  readonly size: number
  /** Keys whose aggregate contains a nonzero total. */
  keys(): Iterable<Group>
}

function add(
  left: readonly bigint[],
  right: readonly bigint[],
  adding: boolean,
) {
  return Array.from(
    { length: Math.max(left.length, right.length) },
    (_, i) => (left[i] ?? 0n) + (adding ? (right[i] ?? 0n) : -(right[i] ?? 0n)),
  )
}

export function groupSums<Group extends string>(
  scope: Scope,
  name: string,
  prefix: StoragePrefix,
  project: (key: Hex, bytes: Uint8Array) => Contribution<Group> | null,
  raw: StateStore,
  listeners: Set<RawRowListener>,
): GroupSums<Group> {
  const { work } = scope
  const totals = new Map<Group, readonly bigint[]>()
  const atoms = new AtomTable<Group>(work)
  const collection = new AtomTable<"membership" | "failure">(work)
  const dependency: Dependency = { name, input: { kind: "prefix", prefix } }
  let invalid = 0

  watchRawRows(scope, prefix, raw, listeners, (visitRows) => {
    const deltas = new Map<Group, readonly bigint[]>()
    const wasInvalid = invalid > 0
    visitRows((key, bytes, adding) => {
      work.counters.decodes++
      work.counters.projections++
      try {
        const contribution = project(key, bytes)
        if (contribution === null) return
        const [group, amounts] = contribution
        deltas.set(group, add(deltas.get(group) ?? [], amounts, adding))
      } catch {
        invalid += adding ? 1 : -1
      }
    })
    for (const [group, delta] of deltas) {
      if (delta.every((amount) => amount === 0n)) continue
      const before = totals.get(group)
      const value = add(before ?? [], delta, true)
      const present = value.some((amount) => amount !== 0n)
      if (present) totals.set(group, value)
      else totals.delete(group)
      if (Boolean(before) !== present) collection.changed("membership")
      work.counters.aggregateUpdates++
      atoms.changed(group)
    }
    if (wasInvalid !== invalid > 0) collection.changed("failure")
  })
  scope.own(() => totals.clear())

  function assertValid() {
    scope.assertReadable()
    collection.observe("failure", () => dependency)
    if (invalid) throw new Error("Invalid storage contribution")
  }
  function observeMembership() {
    assertValid()
    collection.observe("membership", () => dependency)
  }
  return {
    get(group) {
      assertValid()
      atoms.observe(group, () => dependency)
      return totals.get(group) ?? []
    },
    get size() {
      observeMembership()
      return totals.size
    },
    keys() {
      observeMembership()
      return totals.keys()
    },
  }
}
