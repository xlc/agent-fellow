import { collectives, relay } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import type { Hex, JsonValue } from "../../src/types.ts"
import { frameProfile } from "./frame-check.ts"
import {
  assetHubV271CodeHash,
  collectivesV271CodeHash,
  polkadotV270CodeHash,
  relayV271CodeHash,
} from "./reference-runtimes.ts"

const sampleLimit = 5
const relayStorage = await storageFor(relay)
const collectivesStorage = await storageFor(collectives)

function reserveEntries(genesis: Hex, codeHash: Hex) {
  switch (genesis) {
    case assetHubGenesis:
      if (
        codeHash === assetHubV271CodeHash ||
        codeHash === polkadotV270CodeHash(assetHubGenesis)
      )
        return assetHubStorage.entries
      break
    case relayGenesis:
      if (codeHash === relayV271CodeHash) return relayStorage.entries
      break
    case collectivesGenesis:
      if (codeHash === collectivesV271CodeHash)
        return collectivesStorage.entries
  }
  throw new ChainError(
    "unsupported",
    "Native reserve obligations are unreviewed for this runtime",
  )
}

const pendingRefundsLayout =
  "0x24e2888e25413685b6367ac2f87490da82066d47e7e5a61668d4ae327fed905f"

export const nativeReserveObligationsCovered = defineProfiledCheck(
  "error",
  {
    ...frameProfile,
    chains: [assetHubGenesis, relayGenesis, collectivesGenesis],
  },
  (runtime, codecs) => {
    const onRelay = runtime.genesis === relayGenesis
    const entries = reserveEntries(runtime.genesis, runtime.installed.codeHash)
    const candidates =
      runtime.genesis === collectivesGenesis
        ? storageValue(
            collectivesStorage.entries.CollatorSelection.CandidateList.resolve(
              runtime,
              codecs,
            ),
          )
        : undefined
    const accountRows = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    const holds = keyedStorage<[string], readonly { amount: bigint }[]>(
      entries.Balances.Holds.resolve(runtime, codecs),
    )
    const proxies = keyedStorage<[string], readonly [unknown, bigint]>(
      entries.Proxy.Proxies.resolve(runtime, codecs),
    )
    const announcements = keyedStorage(
      entries.Proxy.Announcements.resolve(runtime, codecs),
    )
    const multisigs = keyedStorage(
      entries.Multisig.Multisigs.resolve(runtime, codecs),
    )
    const registrar = onRelay
      ? relayStorage.entries.Registrar.Paras.resolve(runtime, codecs)
      : undefined
    const registrations = registrar && keyedStorage(registrar)
    const refunds = onRelay
      ? codecs.get(runtime.installed, "Registrar", "PendingRefunds")
      : undefined
    if (refunds && refunds.layout !== pendingRefundsLayout)
      throw new ChainError(
        "unsupported",
        "Unknown Registrar.PendingRefunds layout",
      )
    // Both entries store ParaInfo. Validate the new entry's layout before reusing the value codec.
    const pendingRefunds =
      registrar &&
      refunds &&
      keyedStorage({
        ...refunds,
        key: (id: number) => refunds.key(id),
        decode: registrar.decode,
      })
    return {
      data: {
        keys: candidates ? [candidates.address] : [],
        mainTriePrefixes: [
          accountRows.prefix,
          holds.prefix,
          proxies.prefix,
          announcements.prefix,
          multisigs.prefix,
          ...(registrations && pendingRefunds
            ? [registrations.prefix, pendingRefunds.prefix]
            : []),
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
        const registeredByAccount =
          registrations &&
          storage.groupSums(
            "para registration deposits by manager",
            registrations,
            ({ manager, deposit }) => [manager, [deposit]],
          )
        const refundsByAccount =
          pendingRefunds &&
          storage.groupSums(
            "pending para refunds by manager",
            pendingRefunds,
            ({ manager, deposit }) => [manager, [deposit]],
          )
        const list = candidates && storage.value(candidates)
        const deposits =
          list &&
          computed("collator deposits by candidate", () => {
            const grouped = new Map<string, bigint>()
            for (const { who, deposit } of list.get() ?? []) {
              if (deposit > 0n)
                grouped.set(who, (grouped.get(who) ?? 0n) + deposit)
            }
            return grouped
          })
        const payers = computed("native deposit payers", () =>
          [
            ...new Set([
              ...(deposits?.get().keys() ?? []),
              ...proxiesByAccount.keys(),
              ...announcementsByAccount.keys(),
              ...multisigsByAccount.keys(),
              ...(registeredByAccount?.keys() ?? []),
              ...(refundsByAccount?.keys() ?? []),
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
            const [registration = 0n] = registeredByAccount?.get(account) ?? []
            const [refund = 0n] = refundsByAccount?.get(account) ?? []
            const registrarTotal = registration + refund
            const collator = deposits?.get().get(account) ?? 0n
            const required =
              proxyTotal + multisig + held + registrarTotal + collator
            if (required <= reserved) continue
            count++
            if (
              [proxyTotal, multisig, held, registrarTotal, collator].every(
                (value) => value <= reserved,
              )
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
                ...(candidates ? { collator: collator.toString() } : {}),
                ...(onRelay
                  ? {
                      registration: registration.toString(),
                      pendingRefund: refund.toString(),
                    }
                  : {}),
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
