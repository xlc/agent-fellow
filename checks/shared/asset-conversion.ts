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
import { numericFrequencies } from "./numeric-frequencies.ts"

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
        const allocations = numericFrequencies(
          poolRows,
          "LP asset allocations",
          (id) => id,
        )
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
