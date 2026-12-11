import { isDeepStrictEqual } from "node:util"
import type {
  assetHub,
  collectives,
  coretime,
  people,
  relay,
} from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import type { InvariantGroup } from "../../src/invariants/definition.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "./frame-check.ts"

type PolkadotDescriptor =
  | typeof assetHub
  | typeof collectives
  | typeof coretime
  | typeof people
  | typeof relay

export function hasRepeatedReasons(
  records: readonly { id?: unknown; amount: bigint }[],
) {
  const seen: unknown[] = []
  for (const { id } of records) {
    if (seen.some((previous) => isDeepStrictEqual(previous, id))) return true
    seen.push(id)
  }
  return false
}

export async function balanceReasonChecks(
  descriptor: PolkadotDescriptor,
  genesis: Hex,
): Promise<InvariantGroup> {
  const profile = {
    ...frameProfile,
    chains: [genesis] as const,
  }
  const { checks, entries } = await storageFor(descriptor)
  const check = checks(profile)
  const balanceHoldReasons = check("error", ({ Balances }) => {
    const failures = Balances.Holds.count(hasRepeatedReasons)
    return () => expect(failures()).toEqual(0n)
  })
  const balanceHoldsCovered = defineProfiledCheck(
    "error",
    profile,
    (runtime, codecs) => {
      const accounts = keyedStorage(
        entries.System.Account.resolve(runtime, codecs),
      )
      const holds = keyedStorage<
        Parameters<typeof accounts.encode>[0],
        readonly { amount: bigint }[]
      >(entries.Balances.Holds.resolve(runtime, codecs))
      return {
        data: { keys: [], mainTriePrefixes: [holds.prefix, accounts.prefix] },
        build({ storage, computed }) {
          const balances = storage.map(accounts)
          const failures = storage
            .map(holds)
            .count("holds exceeding reserves", (records, owner) => {
              const total = records.reduce(
                (sum, { amount }) => sum + amount,
                0n,
              )
              return total > (balances.get(owner)?.data.reserved ?? 0n)
            })
          return computed("hold coverage", () =>
            expect(failures.get()).toEqual(0),
          )
        },
      }
    },
  )
  const balanceRestrictionsCovered = defineProfiledCheck(
    "error",
    profile,
    (runtime, codecs) => {
      const locks = keyedStorage(
        entries.Balances.Locks.resolve(runtime, codecs),
      )
      const freezes = keyedStorage(
        entries.Balances.Freezes.resolve(runtime, codecs),
      )
      const accounts = keyedStorage(
        entries.System.Account.resolve(runtime, codecs),
      )
      return {
        data: {
          keys: [],
          mainTriePrefixes: [locks.prefix, freezes.prefix, accounts.prefix],
        },
        build({ storage, computed }) {
          const balances = storage.map(accounts)
          const exceedsFrozen = (
            records: readonly { amount: bigint }[],
            owner: Parameters<typeof balances.get>[0],
          ) => {
            const frozen = balances.get(owner)?.data.frozen ?? 0n
            return records.some(({ amount }) => amount > frozen)
          }
          const lockFailures = storage
            .map(locks)
            .count("locks exceeding frozen balances", exceedsFrozen)
          const freezeFailures = storage
            .map(freezes)
            .count("freezes exceeding frozen balances", exceedsFrozen)
          return computed("frozen balance coverage", () =>
            expect([lockFailures.get(), freezeFailures.get()]).toEqual([0, 0]),
          )
        },
      }
    },
  )
  const group = {
    balanceHoldReasons,
    balanceHoldsCovered,
    balanceRestrictionsCovered,
  }
  if (genesis !== relayGenesis && genesis !== assetHubGenesis) return group
  const balanceFreezeReasons = check("error", ({ Balances }) => {
    const failures = Balances.Freezes.count(hasRepeatedReasons)
    return () => expect(failures()).toEqual(0n)
  })
  return { ...group, balanceFreezeReasons }
}
