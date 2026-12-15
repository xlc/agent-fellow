import { collectives, relay } from "../../.papi/descriptors/dist/index.js"
import type { StorageCodecs } from "../../src/chain/codecs.ts"
import {
  assetHubGenesis,
  collectivesGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import type { RuntimeContext } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import type { JsonValue } from "../../src/types.ts"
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

const pendingRefundsLayout =
  "0x24e2888e25413685b6367ac2f87490da82066d47e7e5a61668d4ae327fed905f"

function reserveStorage(runtime: RuntimeContext, codecs: StorageCodecs) {
  const { genesis, installed } = runtime
  const { codeHash } = installed
  if (
    genesis === assetHubGenesis &&
    (codeHash === assetHubV271CodeHash ||
      codeHash === polkadotV270CodeHash(genesis))
  )
    return { entries: assetHubStorage.entries }

  if (genesis === collectivesGenesis && codeHash === collectivesV271CodeHash) {
    const { entries } = collectivesStorage
    return {
      entries,
      candidates: storageValue(
        entries.CollatorSelection.CandidateList.resolve(runtime, codecs),
      ),
    }
  }

  if (genesis === relayGenesis && codeHash === relayV271CodeHash) {
    const { entries } = relayStorage
    const registrar = entries.Registrar.Paras.resolve(runtime, codecs)
    const refunds = codecs.get(installed, "Registrar", "PendingRefunds")
    // Both entries store ParaInfo. Check the new layout before reusing its value codec.
    if (refunds.layout !== pendingRefundsLayout)
      throw new ChainError(
        "unsupported",
        "Unknown Registrar.PendingRefunds layout",
      )
    return {
      entries,
      registrations: keyedStorage(registrar),
      pendingRefunds: keyedStorage({
        ...refunds,
        key: (id: number) => refunds.key(id),
        decode: registrar.decode,
      }),
    }
  }

  throw new ChainError(
    "unsupported",
    "Native reserve obligations are unreviewed for this runtime",
  )
}

export const nativeReserveObligationsCovered = defineProfiledCheck(
  "error",
  {
    ...frameProfile,
    chains: [assetHubGenesis, relayGenesis, collectivesGenesis],
  },
  (runtime, codecs) => {
    const { entries, candidates, registrations, pendingRefunds } =
      reserveStorage(runtime, codecs)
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
          const collators = deposits?.get()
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
            const collator = collators?.get(account) ?? 0n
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
                ...(registrations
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
