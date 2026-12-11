import { isDeepStrictEqual } from "node:util"
import {
  assetHubGenesis,
  peopleGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

type Allocations = {
  readonly counts: Map<number, number>
  readonly maximum?: number
  readonly duplicates: number
}

function add({ counts, maximum, duplicates }: Allocations, id: number) {
  const before = counts.get(id) ?? 0
  counts.set(id, before + 1)
  return {
    counts,
    maximum: maximum === undefined || id > maximum ? id : maximum,
    duplicates: before === 1 ? duplicates + 1 : duplicates,
  }
}

function remove({ counts, maximum, duplicates }: Allocations, id: number) {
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

export const assetConversionPools = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis, peopleGenesis] },
  (runtime, codecs) => {
    const { AssetConversion, PoolAssets } = assetHubStorage.entries
    const pools = keyedStorage(AssetConversion.Pools.resolve(runtime, codecs))
    const fees = keyedStorage(AssetConversion.PoolFees.resolve(runtime, codecs))
    const assets = keyedStorage(PoolAssets.Asset.resolve(runtime, codecs))
    const nextCodec = AssetConversion.NextPoolAssetId.resolve(runtime, codecs)
    const next = {
      address: { childTrie: null, key: nextCodec.key() },
      codec: nextCodec,
    }
    return {
      data: {
        keys: [next.address],
        mainTriePrefixes: [pools.prefix, fees.prefix, assets.prefix],
      },
      build({ storage, computed }) {
        const poolRows = storage.map(pools)
        const assetRows = storage.map(assets)
        const nextId = storage.value(next)
        const invalidPairs = poolRows.count(
          "pools pairing an asset with itself",
          (_, [[left, right]]) => isDeepStrictEqual(left, right),
        )
        const missingAssets = poolRows.count(
          "missing LP assets",
          (id) => !assetRows.has([id]),
        )
        const missingPools = storage
          .map(fees)
          .count("pool fees without pools", (_, key) => !poolRows.has(key))
        const allocations = poolRows.reduceIncremental("LP asset allocations", {
          initial: (): Allocations => ({ counts: new Map(), duplicates: 0 }),
          project: (id) => id,
          add,
          remove,
        })
        return computed("pool integrity", () => {
          const { maximum, duplicates } = allocations.get()
          const next = nextId.get()
          return expect({
            duplicateLpAssets: duplicates,
            invalidPairs: invalidPairs.get(),
            missingLpAssets: missingAssets.get(),
            feesWithoutPools: missingPools.get(),
            nextIdCoversAllocations:
              maximum === undefined || (next !== undefined && maximum < next),
          }).toEqual({
            duplicateLpAssets: 0,
            invalidPairs: 0,
            missingLpAssets: 0,
            feesWithoutPools: 0,
            nextIdCoversAllocations: true,
          })
        })
      },
    }
  },
)
