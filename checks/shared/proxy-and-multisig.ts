import { AccountId } from "@polkadot-api/substrate-bindings"
import {
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
  coretimeGenesis,
  peopleGenesis,
  polkadotChains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { ChainError, type Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import type { GroupSums } from "../../src/reactive/group-sums.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

const profile = { ...frameProfile, chains: polkadotChains }
const accountId = AccountId()
const { entries } = assetHubStorage
const [collectiveStorage, coretimeStorage, peopleStorage, relayStorage] =
  await Promise.all([
    storageFor(collectives),
    storageFor(coretime),
    storageFor(people),
    storageFor(relay),
  ])

type ProxyDefinition = {
  delegate: string
  proxy_type: { type: string }
  delay: number
}
type ProxyProfile = {
  proxies: StorageEntry<[string], [readonly ProxyDefinition[], bigint]>
  types: readonly string[]
}

const proxyProfiles = new Map<Hex, ProxyProfile>([
  [
    assetHubGenesis,
    {
      proxies: entries.Proxy.Proxies,
      types: [
        "Any",
        "NonTransfer",
        "CancelProxy",
        "Assets",
        "AssetOwner",
        "AssetManager",
        "Collator",
        "Governance",
        "Staking",
        "NominationPools",
        "Auction",
        "ParaRegistration",
        "StakingOperator",
      ],
    },
  ],
  [
    collectivesGenesis,
    {
      proxies: collectiveStorage.entries.Proxy.Proxies,
      types: [
        "Any",
        "NonTransfer",
        "CancelProxy",
        "Collator",
        "Alliance",
        "Fellowship",
        "Ambassador",
        "Secretary",
      ],
    },
  ],
  [
    coretimeGenesis,
    {
      proxies: coretimeStorage.entries.Proxy.Proxies,
      types: [
        "Any",
        "NonTransfer",
        "CancelProxy",
        "Broker",
        "CoretimeRenewer",
        "OnDemandPurchaser",
        "Collator",
      ],
    },
  ],
  [
    peopleGenesis,
    {
      proxies: peopleStorage.entries.Proxy.Proxies,
      types: [
        "Any",
        "NonTransfer",
        "CancelProxy",
        "Identity",
        "IdentityJudgement",
        "Collator",
      ],
    },
  ],
  [
    relayGenesis,
    {
      proxies: relayStorage.entries.Proxy.Proxies,
      types: [
        "Any",
        "NonTransfer",
        "Governance",
        "Staking",
        "CancelProxy",
        "Auction",
        "NominationPools",
        "ParaRegistration",
      ],
    },
  ],
])

function proxyOrder(
  definitions: readonly ProxyDefinition[],
  types: readonly string[],
) {
  let previous: { account: Uint8Array; type: number; delay: number } | undefined
  for (const { delegate, proxy_type, delay } of definitions) {
    const type = types.indexOf(proxy_type.type)
    if (type === -1)
      throw new Error("Unknown proxy type in reviewed storage layout")
    const account = accountId.enc(delegate)
    if (previous) {
      const order =
        Buffer.compare(previous.account, account) ||
        previous.type - type ||
        previous.delay - delay
      if (order >= 0) return false
    }
    previous = { account, type, delay }
  }
  return true
}

function uncoveredReserves(
  reserved: (accountKey: Hex) => bigint,
  ...obligations: readonly GroupSums[]
) {
  let uncovered = 0
  const owners = new Set(obligations.flatMap((amounts) => [...amounts.keys()]))
  for (const owner of owners) {
    const required = obligations.reduce(
      (total, amounts) => total + (amounts.get(owner)[0] ?? 0n),
      0n,
    )
    if (required > reserved(owner)) uncovered++
  }
  return uncovered
}

export const proxyIntegrity = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const reference = proxyProfiles.get(runtime.genesis)
    if (!reference)
      throw new ChainError("unsupported", "Unknown proxy configuration")
    const proxies = keyedStorage(reference.proxies.resolve(runtime, codecs))
    const announcements = keyedStorage(
      entries.Proxy.Announcements.resolve(runtime, codecs),
    )
    const accounts = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          proxies.prefix,
          announcements.prefix,
          accounts.prefix,
        ],
      },
      build({ storage, computed }) {
        const current = storage.map(proxies)
        const balances = storage.map(accounts)
        const unordered = current.count(
          "unordered proxy definitions",
          ([definitions]) => !proxyOrder(definitions, reference.types),
        )
        const selfDelegated = current.count(
          "accounts proxying themselves",
          ([definitions], [owner]) =>
            definitions.some(({ delegate }) => delegate === owner),
        )
        const proxyDeposits = storage.groupSums(
          "proxy deposits by account",
          proxies,
          ([, deposit], key) => [accounts.encode(key), [deposit]],
        )
        const announcedDeposits = storage.groupSums(
          "proxy announcement deposits by account",
          announcements,
          ([, deposit], key) => [accounts.encode(key), [deposit]],
        )
        return computed("proxy integrity", () =>
          expect({
            unorderedDefinitions: unordered.get(),
            selfDelegations: selfDelegated.get(),
            uncoveredAccounts: uncoveredReserves(
              (key) =>
                balances.get(accounts.decodeKey(key))?.data.reserved ?? 0n,
              proxyDeposits,
              announcedDeposits,
            ),
          }).toEqual({
            unorderedDefinitions: 0,
            selfDelegations: 0,
            uncoveredAccounts: 0,
          }),
        )
      },
    }
  },
)

export const multisigIntegrity = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const multisigs = keyedStorage(
      entries.Multisig.Multisigs.resolve(runtime, codecs),
    )
    const accounts = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [multisigs.prefix, accounts.prefix] },
      build({ storage, computed }) {
        const operations = storage.map(multisigs)
        const balances = storage.map(accounts)
        const invalidApprovals = operations.count(
          "unordered or duplicate multisig approvals",
          ({ approvals }) => {
            let previous: Uint8Array | undefined
            for (const signer of approvals) {
              const current = accountId.enc(signer)
              if (previous && Buffer.compare(previous, current) >= 0)
                return true
              previous = current
            }
            return false
          },
        )
        const missingDepositor = operations.count(
          "multisigs without the depositor's approval",
          ({ approvals, depositor }) => !approvals.includes(depositor),
        )
        const deposits = storage.groupSums(
          "multisig deposits by signer",
          multisigs,
          ({ deposit, depositor }) => [accounts.encode([depositor]), [deposit]],
        )
        return computed("multisig integrity", () =>
          expect({
            unorderedApprovals: invalidApprovals.get(),
            missingDepositors: missingDepositor.get(),
            uncoveredAccounts: uncoveredReserves(
              (key) =>
                balances.get(accounts.decodeKey(key))?.data.reserved ?? 0n,
              deposits,
            ),
          }).toEqual({
            unorderedApprovals: 0,
            missingDepositors: 0,
            uncoveredAccounts: 0,
          }),
        )
      },
    }
  },
)
