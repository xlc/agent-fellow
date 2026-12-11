import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { numericFrequencies } from "../shared/numeric-frequencies.ts"

export const assetPrecompileIndexes = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const {
      AssetIndexToForeignAssetId,
      ForeignAssetIdToAssetIndex,
      NextAssetIndex,
    } = assetHubStorage.entries.AssetsPrecompiles
    const byIndex = keyedStorage(
      AssetIndexToForeignAssetId.resolve(runtime, codecs),
    )
    const byAsset = keyedStorage(
      ForeignAssetIdToAssetIndex.resolve(runtime, codecs),
    )
    const codec = NextAssetIndex.resolve(runtime, codecs)
    const address = { childTrie: null, key: codec.key() }
    return {
      data: {
        keys: [address],
        mainTriePrefixes: [byIndex.prefix, byAsset.prefix],
      },
      build({ storage, computed }) {
        const indexes = storage.map(byIndex)
        const assetIds = storage.map(byAsset)
        const next = storage.value({ address, codec, whenMissing: () => 0 })
        const wrongIndexes = indexes.count(
          "indexes without their asset reverse entry",
          (asset, [index]) => assetIds.get([asset]) !== index,
        )
        const wrongAssets = assetIds.count(
          "assets without their index entry",
          (index, key) => {
            const asset = indexes.get([index])
            return (
              asset === undefined ||
              byAsset.encode([asset]) !== byAsset.encode(key)
            )
          },
        )
        const allocations = numericFrequencies(
          indexes,
          "foreign asset indexes",
          (_, [index]) => index,
        )
        return computed("foreign asset precompile indexes", () => {
          const { maximum = -1 } = allocations.get()
          return expect({
            wrongIndexes: wrongIndexes.get(),
            wrongAssets: wrongAssets.get(),
            nextIndexCoversAllocations: maximum < next.get(),
          }).toEqual({
            wrongIndexes: 0,
            wrongAssets: 0,
            nextIndexCoversAllocations: true,
          })
        })
      },
    }
  },
)
