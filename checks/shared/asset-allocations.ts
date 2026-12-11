import type { ReactiveMap } from "../../src/reactive/collection.ts"
import type { Value } from "../../src/reactive/computed.ts"

type Allocations = {
  readonly counts: Map<number, number>
  readonly maximum?: number
  readonly duplicates: number
}

function addAllocation(
  { counts, maximum, duplicates }: Allocations,
  id: number,
) {
  const before = counts.get(id) ?? 0
  counts.set(id, before + 1)
  return {
    counts,
    maximum: maximum === undefined || id > maximum ? id : maximum,
    duplicates: before === 1 ? duplicates + 1 : duplicates,
  }
}

function removeAllocation(
  { counts, maximum, duplicates }: Allocations,
  id: number,
) {
  const before = counts.get(id) ?? 0
  if (before > 1) counts.set(id, before - 1)
  else counts.delete(id)
  if (id === maximum && before === 1) {
    maximum = undefined
    for (const remaining of counts.keys()) {
      if (maximum === undefined || remaining > maximum) maximum = remaining
    }
  }
  return {
    counts,
    maximum,
    duplicates: before === 2 ? duplicates - 1 : duplicates,
  }
}

export function assetAllocations<K, V>(
  rows: ReactiveMap<K, V>,
  name: string,
  project: (value: V, key: K) => number,
): Value<Pick<Allocations, "maximum" | "duplicates">> {
  return rows.reduceIncremental(name, {
    initial: (): Allocations => ({ counts: new Map(), duplicates: 0 }),
    project,
    add: addAllocation,
    remove: removeAllocation,
  })
}
