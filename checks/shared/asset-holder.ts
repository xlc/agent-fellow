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
import { assetBalanceCheck } from "./asset-balance.ts"
import { hasRepeatedReasons } from "./balance-reasons.ts"
import { frameProfile } from "./frame-check.ts"

const peopleStorage = await storageFor(people)

function holderJoins<K extends readonly unknown[]>(
  genesis: Hex,
  holds: StorageEntry<K, readonly { amount: bigint }[]>,
  totals: StorageEntry<K, bigint>,
  accounts: StorageEntry<K, unknown>,
) {
  const assetHolderTotals = assetBalanceCheck(
    genesis,
    holds,
    totals,
    (items) => {
      const total = items.reduce((sum, { amount }) => sum + amount, 0n)
      return total === 0n ? undefined : total
    },
  )
  const assetHolderAccounts = defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      const balances = keyedStorage(totals.resolve(runtime, codecs))
      const assets = keyedStorage(accounts.resolve(runtime, codecs))
      return {
        data: { keys: [], mainTriePrefixes: [balances.prefix, assets.prefix] },
        build({ storage, computed }) {
          const holders = storage.map(assets)
          const missing = storage
            .map(balances)
            .count(
              "held balances without asset accounts",
              (amount, key) => amount !== 0n && !holders.has(key),
            )
          return computed("asset accounts", () =>
            expect(missing.get()).toEqual(0),
          )
        },
      }
    },
  )
  return { assetHolderTotals, assetHolderAccounts }
}

export function assetHolderChecks(
  genesis: typeof assetHubGenesis | typeof peopleGenesis,
) {
  const joins =
    genesis === assetHubGenesis
      ? holderJoins(
          assetHubGenesis,
          assetHubStorage.entries.AssetsHolder.Holds,
          assetHubStorage.entries.AssetsHolder.BalancesOnHold,
          assetHubStorage.entries.Assets.Account,
        )
      : holderJoins(
          peopleGenesis,
          peopleStorage.entries.AssetsHolder.Holds,
          peopleStorage.entries.AssetsHolder.BalancesOnHold,
          peopleStorage.entries.Assets.Account,
        )
  const storage = genesis === assetHubGenesis ? assetHubStorage : peopleStorage
  const check = storage.checks({ ...frameProfile, chains: [genesis] })
  return {
    ...joins,
    assetHolderAmounts: check("error", ({ AssetsHolder }) => {
      const failures = AssetsHolder.Holds.count((holds) =>
        holds.some(({ amount }) => amount === 0n),
      )
      return () => expect(failures()).toEqual(0n)
    }),
    assetHolderReasons: check("error", ({ AssetsHolder }) => {
      const failures = AssetsHolder.Holds.count(hasRepeatedReasons)
      return () => expect(failures()).toEqual(0n)
    }),
  }
}
