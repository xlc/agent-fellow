import { people } from "../../.papi/descriptors/dist/index.js"
import { peopleGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [peopleGenesis] as const }
const { checks, entries } = await storageFor(people)

export const peopleKeyCount = checks(profile)("error", ({ People }) => {
  const stored = People.CounterForKeys()
  const actual = People.Keys.count(() => true)
  return () => expect(actual()).toEqual(BigInt(stored()))
})

export const coinageAssetIndex = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { AssetToInstance, Instances } = entries.Coinage
    const byAsset = keyedStorage(AssetToInstance.resolve(runtime, codecs))
    const instances = keyedStorage(Instances.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [byAsset.prefix, instances.prefix] },
      build({ storage, computed }) {
        const indexed = storage.map(byAsset)
        const records = storage.map(instances)
        const missing = records.count(
          "coinage instances absent from their asset index",
          ({ asset_id }, [id]) => !indexed.has([asset_id, id]),
        )
        const mismatched = indexed.count(
          "coinage asset index with the wrong instance",
          (_, key) => {
            const [, id] = key
            const instance = records.get([id])
            return (
              !instance ||
              byAsset.encode(key) !== byAsset.encode([instance.asset_id, id])
            )
          },
        )
        return computed("coinage asset index integrity", () =>
          expect({
            missingInstances: missing.get(),
            mismatchedIndex: mismatched.get(),
          }).toEqual({ missingInstances: 0, mismatchedIndex: 0 }),
        )
      },
    }
  },
)

export const chunkPageCommitments = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (runtime.installed.specVersion < 2_005_001)
      throw new ChainError(
        "unsupported",
        "People chunk page initialization is unreviewed for this runtime",
      )
    const { Chunks, ChunkPageHashes } = entries.ChunksManager
    const pages = keyedStorage(Chunks.resolve(runtime, codecs))
    const commitments = keyedStorage(ChunkPageHashes.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [pages.prefix, commitments.prefix] },
      build({ storage, computed }) {
        const hashes = storage.map(commitments)
        const missing = storage
          .map(pages)
          .count(
            "uploaded People pages without commitments",
            (_, key) => !hashes.has(key),
          )
        return computed("People chunk page commitments", () =>
          expect(missing.get()).toEqual(0),
        )
      },
    }
  },
)
