import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import type { JsonValue } from "../../src/types.ts"
import { frameProfile } from "../shared/frame-check.ts"
import {
  assetHubV271CodeHash,
  polkadotV270CodeHash,
} from "../shared/reference-runtimes.ts"

const sampleLimit = 5

export const nativeReserveObligationsCovered = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const { codeHash } = runtime.installed
    if (
      codeHash !== assetHubV271CodeHash &&
      codeHash !== polkadotV270CodeHash(assetHubGenesis)
    )
      throw new ChainError(
        "unsupported",
        "Native reserve obligations are unreviewed for this runtime",
      )
    const {
      Balances,
      Multisig,
      Proxy: proxyStorage,
      System,
    } = assetHubStorage.entries
    const accountRows = keyedStorage(System.Account.resolve(runtime, codecs))
    const holds = keyedStorage(Balances.Holds.resolve(runtime, codecs))
    const proxies = keyedStorage(proxyStorage.Proxies.resolve(runtime, codecs))
    const announcements = keyedStorage(
      proxyStorage.Announcements.resolve(runtime, codecs),
    )
    const multisigs = keyedStorage(Multisig.Multisigs.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          accountRows.prefix,
          holds.prefix,
          proxies.prefix,
          announcements.prefix,
          multisigs.prefix,
        ],
      },
      build({ storage, computed }) {
        const balances = storage.map(accountRows)
        const holdRows = storage.map(holds)
        const proxiesByAccount = storage.groupSums(
          "proxy definition deposits by payer",
          proxies,
          ([, amount], [payer]) => [payer, [amount]],
        )
        const announcementsByAccount = storage.groupSums(
          "proxy announcement deposits by payer",
          announcements,
          ([, amount], [payer]) => [payer, [amount]],
        )
        const multisigsByAccount = storage.groupSums(
          "multisig deposits by payer",
          multisigs,
          ({ depositor, deposit }) => [depositor, [deposit]],
        )
        const payers = computed("native deposit payers", () =>
          [
            ...new Set([
              ...proxiesByAccount.keys(),
              ...announcementsByAccount.keys(),
              ...multisigsByAccount.keys(),
            ]),
          ].sort(),
        )
        return computed("native reserve obligation coverage", () => {
          let count = 0
          let jointOnly = 0
          const samples: JsonValue[] = []
          for (const account of payers.get()) {
            const [proxy = 0n] = proxiesByAccount.get(account)
            const [announcement = 0n] = announcementsByAccount.get(account)
            const [multisig = 0n] = multisigsByAccount.get(account)
            const reserved = balances.get([account])?.data.reserved ?? 0n
            const held = (holdRows.get([account]) ?? []).reduce(
              (sum, { amount }) => sum + amount,
              0n,
            )
            const proxyTotal = proxy + announcement
            const required = proxyTotal + multisig + held
            if (required <= reserved) continue
            count++
            if (
              proxyTotal <= reserved &&
              multisig <= reserved &&
              held <= reserved
            )
              jointOnly++
            if (samples.length < sampleLimit) {
              samples.push({
                account,
                required: required.toString(),
                reserved: reserved.toString(),
                held: held.toString(),
                proxy: proxy.toString(),
                announcement: announcement.toString(),
                multisig: multisig.toString(),
              })
            }
          }
          return expect(count).toEqual(0, () => ({
            details: {
              count,
              jointOnly,
              truncated: count > sampleLimit,
              accounts: samples,
            },
          }))
        })
      },
    }
  },
)
