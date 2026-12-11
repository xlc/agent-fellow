import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

type Owned = { owner: string }
type Collection = Owned & { items: number }
type OwnershipStorage = {
  collections: StorageEntry<[number], Collection>
  items: StorageEntry<[number, number], Owned>
  collectionOwners: StorageEntry<[string, number], null>
  itemOwners: StorageEntry<[string, number, number], null>
  collectionDetails?: readonly StorageEntry<[number], unknown>[]
}

function ownershipCheck(entries: OwnershipStorage) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [assetHubGenesis] },
    (runtime, codecs) => {
      const collections = keyedStorage(
        entries.collections.resolve(runtime, codecs),
      )
      const items = keyedStorage(entries.items.resolve(runtime, codecs))
      const collectionOwners = keyedStorage(
        entries.collectionOwners.resolve(runtime, codecs),
      )
      const itemOwners = keyedStorage(
        entries.itemOwners.resolve(runtime, codecs),
      )
      const details =
        entries.collectionDetails?.map((entry) =>
          keyedStorage(entry.resolve(runtime, codecs)),
        ) ?? []
      return {
        data: {
          keys: [],
          mainTriePrefixes: [
            collections,
            items,
            collectionOwners,
            itemOwners,
            ...details,
          ].map(({ prefix }) => prefix),
        },
        build({ storage, computed }) {
          const collectionsById = storage.map(collections)
          const itemsById = storage.map(items)
          const collectionIndex = storage.map(collectionOwners)
          const itemIndex = storage.map(itemOwners)
          const itemCounts = storage.groupSums(
            "items per collection",
            items,
            (_, [collection]) => [collections.encode([collection]), [1n]],
          )
          const badCounts = collectionsById.count(
            "item counter mismatches",
            ({ items }, key) =>
              BigInt(items) !==
              (itemCounts.get(collections.encode(key))[0] ?? 0n),
          )
          const unindexedCollections = collectionsById.count(
            "missing collection ownership entries",
            ({ owner }, [id]) => !collectionIndex.has([owner, id]),
          )
          const wrongCollectionIndex = collectionIndex.count(
            "incorrect collection ownership entries",
            (_, [owner, id]) => collectionsById.get([id])?.owner !== owner,
          )
          const unindexedItems = itemsById.count(
            "missing item ownership entries",
            ({ owner }, [collection, item]) =>
              !itemIndex.has([owner, collection, item]),
          )
          const wrongItemIndex = itemIndex.count(
            "incorrect item ownership entries",
            (_, [owner, collection, item]) =>
              itemsById.get([collection, item])?.owner !== owner,
          )
          const orphanDetails = details.map((descriptor) =>
            storage
              .map(descriptor)
              .count(
                "collection details without a collection",
                (_, key) => !collectionsById.has(key),
              ),
          )
          const orphanItems = computed("items without a collection", () => {
            let count = 0
            for (const key of itemCounts.keys()) {
              if (!collectionsById.has(collections.decodeKey(key))) count++
            }
            return count
          })
          return computed("collection and item ownership", () =>
            expect({
              badItemCounts: badCounts.get(),
              unindexedCollections: unindexedCollections.get(),
              wrongCollectionOwners: wrongCollectionIndex.get(),
              unindexedItems: unindexedItems.get(),
              wrongItemOwners: wrongItemIndex.get(),
              missingItemCollections: orphanItems.get(),
              orphanCollectionDetails: orphanDetails.reduce(
                (sum, count) => sum + count.get(),
                0,
              ),
            }).toEqual({
              badItemCounts: 0,
              unindexedCollections: 0,
              wrongCollectionOwners: 0,
              unindexedItems: 0,
              wrongItemOwners: 0,
              missingItemCollections: 0,
              orphanCollectionDetails: 0,
            }),
          )
        },
      }
    },
  )
}

const { Nfts, Uniques } = assetHubStorage.entries

export const nftOwnership = ownershipCheck({
  collections: Nfts.Collection,
  items: Nfts.Item,
  collectionOwners: Nfts.CollectionAccount,
  itemOwners: Nfts.Account,
  collectionDetails: [Nfts.CollectionMetadataOf, Nfts.CollectionConfigOf],
})

export const uniquesOwnership = ownershipCheck({
  collections: Uniques.Class,
  items: Uniques.Asset,
  collectionOwners: Uniques.ClassAccount,
  itemOwners: Uniques.Account,
})
