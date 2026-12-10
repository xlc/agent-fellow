import {
  Blake2256,
  type UnifiedMetadata,
} from "@polkadot-api/substrate-bindings"
import { toHex } from "./rpc.ts"
import type { Hex } from "./source.ts"

type Storage = NonNullable<UnifiedMetadata["pallets"][number]["storage"]>
type Lookup = UnifiedMetadata["lookup"]

const encoder = new TextEncoder()

function digest(value: unknown): Hex {
  return toHex(Blake2256(encoder.encode(JSON.stringify(value))))
}

/** Hash only the reachable SCALE definitions. Portable lookup IDs are local to each runtime. */
export function storageLayout(
  lookup: Lookup,
  storage: Storage,
  item: Storage["items"][number],
): Hex {
  const ancestors = new Map<number, number>()
  const cache = new Map<number, Hex>()
  let backReferences = 0

  function describe(id: number): string {
    const cached = cache.get(id)
    if (cached) return cached
    const depth = ancestors.get(id)
    if (depth !== undefined) {
      backReferences++
      return `ancestor:${ancestors.size - depth}`
    }
    const type = lookup[id]
    if (!type || type.id !== id) throw new Error("Unknown SCALE lookup entry")
    const before = backReferences
    ancestors.set(id, ancestors.size)
    const def = type.def
    let body: unknown
    switch (def.tag) {
      case "primitive":
        body = def.value.tag
        break
      case "tuple":
        body = def.value.map(describe)
        break
      case "sequence":
      case "compact":
        body = describe(def.value)
        break
      case "array":
        body = [def.value.len, describe(def.value.type)]
        break
      case "bitSequence": {
        const order = lookup[def.value.bitOrderType]?.path.at(-1)
        if (!order) throw new Error("Missing bit order in storage metadata")
        body = [describe(def.value.bitStoreType), order]
        break
      }
      case "composite":
        body = def.value.map(field)
        break
      case "variant":
        body = [...def.value]
          .sort((a, b) => a.index - b.index)
          .map((v) => [v.index, v.name, v.fields.map(field)])
        break
    }
    ancestors.delete(id)
    const result = digest([def.tag, body])
    // A back-reference depends on the enclosing types. Only closed shapes can be reused here.
    if (backReferences === before) cache.set(id, result)
    return result
  }

  function field(input: { name: string | undefined; type: number }) {
    return [input.name, describe(input.type)]
  }

  const { type } = item
  const layout =
    type.tag === "plain"
      ? ["plain", describe(type.value)]
      : [
          "map",
          type.value.hashers.map((h) => h.tag),
          describe(type.value.key),
          describe(type.value.value),
        ]
  return digest([
    storage.prefix,
    item.name,
    item.modifier,
    item.modifier === 1 ? item.fallback : null,
    layout,
  ])
}
