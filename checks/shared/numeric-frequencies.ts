import type { ReactiveMap } from "../../src/reactive/collection.ts"
import type { Value } from "../../src/reactive/computed.ts"

type Frequencies<N extends number | bigint> = {
  readonly counts: Map<N, number>
  readonly maximum?: N
  readonly duplicates: number
}

function addValue<N extends number | bigint>(
  { counts, maximum, duplicates }: Frequencies<N>,
  id: N,
) {
  const before = counts.get(id) ?? 0
  counts.set(id, before + 1)
  return {
    counts,
    maximum: maximum === undefined || id > maximum ? id : maximum,
    duplicates: before === 1 ? duplicates + 1 : duplicates,
  }
}

function removeValue<N extends number | bigint>(
  { counts, maximum, duplicates }: Frequencies<N>,
  id: N,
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

export function numericFrequencies<K, V, N extends number | bigint>(
  rows: ReactiveMap<K, V>,
  name: string,
  project: (value: V, key: K) => N,
): Value<Pick<Frequencies<N>, "maximum" | "duplicates">> {
  return rows.reduceIncremental(name, {
    initial: (): Frequencies<N> => ({ counts: new Map(), duplicates: 0 }),
    project,
    add: addValue,
    remove: removeValue,
  })
}
