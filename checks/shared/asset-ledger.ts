import { people } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  peopleGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

type AssetLedger<Id> = {
  Asset: StorageEntry<
    [Id],
    {
      supply: bigint
      accounts: number
      sufficients: number
      approvals: number
      status: { type: string }
    }
  >
  Account: StorageEntry<
    [Id, string],
    { balance: bigint; reason: { type: string } }
  >
  Approvals: StorageEntry<[Id, string, string], unknown>
  Metadata: StorageEntry<[Id], unknown>
  Reserves: StorageEntry<[Id], unknown>
}

function ledgerCheck<Id>(
  genesis: Hex,
  ledger: AssetLedger<Id>,
  holder?: StorageEntry<[Id, string], bigint>,
) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      const asset = keyedStorage(ledger.Asset.resolve(runtime, codecs))
      const account = keyedStorage(ledger.Account.resolve(runtime, codecs))
      const approvals = keyedStorage(ledger.Approvals.resolve(runtime, codecs))
      const metadata = keyedStorage(ledger.Metadata.resolve(runtime, codecs))
      const reserves = keyedStorage(ledger.Reserves.resolve(runtime, codecs))
      const holds = holder && keyedStorage(holder.resolve(runtime, codecs))
      const maps = [asset, account, approvals, metadata, reserves]
      return {
        data: {
          keys: [],
          mainTriePrefixes: [
            ...maps.map(({ prefix }) => prefix),
            ...(holds ? [holds.prefix] : []),
          ],
        },
        build({ storage, computed }) {
          const assets = storage.map(asset)
          const balances = storage.groupSums(
            "asset account balances and counts",
            account,
            ({ balance, reason }, [id]) => [
              asset.encode([id]),
              [balance, 1n, reason.type === "Sufficient" ? 1n : 0n],
            ],
          )
          const approvalCounts = storage.groupSums(
            "asset approval counts",
            approvals,
            (_, [id]) => [asset.encode([id]), [1n]],
          )
          const held =
            holds &&
            storage.groupSums("asset held balances", holds, (amount, [id]) => [
              asset.encode([id]),
              [amount],
            ])
          const outOfBalance = assets.count(
            "asset balances or counters disagree",
            (assetInfo, key) => {
              if (assetInfo.status.type === "Destroying") return false
              const group = asset.encode(key)
              const [balance = 0n, accounts = 0n, sufficients = 0n] =
                balances.get(group)
              const [approvalCount = 0n] = approvalCounts.get(group)
              const [heldBalance = 0n] = held?.get(group) ?? []
              return (
                assetInfo.supply < balance + heldBalance ||
                BigInt(assetInfo.accounts) !== accounts ||
                BigInt(assetInfo.sufficients) !== sufficients ||
                BigInt(assetInfo.approvals) !== approvalCount
              )
            },
          )
          const orphanMetadata = storage
            .map(metadata)
            .count("asset metadata without asset", (_, key) => !assets.has(key))
          const orphanReserves = storage
            .map(reserves)
            .count("asset reserves without asset", (_, key) => !assets.has(key))
          const orphanAssetIds = computed(
            "asset ids without a registered asset",
            () => {
              const orphans = new Set<Hex>()
              for (const groups of [balances.keys(), approvalCounts.keys()]) {
                for (const key of groups) {
                  if (!assets.has(asset.decodeKey(key))) orphans.add(key)
                }
              }
              return orphans.size
            },
          )
          return computed("asset ledger integrity", () => {
            return expect({
              mismatchedAssets: outOfBalance.get(),
              orphanAssetIds: orphanAssetIds.get(),
              orphanMetadata: orphanMetadata.get(),
              orphanReserves: orphanReserves.get(),
            }).toEqual({
              mismatchedAssets: 0,
              orphanAssetIds: 0,
              orphanMetadata: 0,
              orphanReserves: 0,
            })
          })
        },
      }
    },
  )
}

const hub = assetHubStorage.entries
const peopleEntries = (await storageFor(people)).entries

export const assetHubLedgers = {
  assetLedger: ledgerCheck(
    assetHubGenesis,
    hub.Assets,
    hub.AssetsHolder.BalancesOnHold,
  ),
  poolAssetLedger: ledgerCheck(assetHubGenesis, hub.PoolAssets),
  foreignAssetLedger: ledgerCheck(assetHubGenesis, hub.ForeignAssets),
}

export const peopleLedgers = {
  assetLedger: ledgerCheck(
    peopleGenesis,
    peopleEntries.Assets,
    peopleEntries.AssetsHolder.BalancesOnHold,
  ),
  poolAssetLedger: ledgerCheck(peopleGenesis, peopleEntries.PoolAssets),
}
