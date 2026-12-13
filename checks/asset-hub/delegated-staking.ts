import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import {
  assetHubV271CodeHash,
  polkadotV270CodeHash,
} from "../shared/reference-runtimes.ts"

export const delegatedStakingIntegrity = defineProfiledCheck(
  "error",
  { ...frameProfile, chains: [assetHubGenesis] },
  (runtime, codecs) => {
    const { Agents, Delegators } = assetHubStorage.entries.DelegatedStaking
    const agents = keyedStorage(Agents.resolve(runtime, codecs))
    const delegators = keyedStorage(Delegators.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [agents.prefix, delegators.prefix] },
      build({ storage, computed }) {
        const ledgers = storage.map(agents)
        const delegations = storage.map(delegators)
        const totals = storage.groupSums(
          "delegated stake per agent",
          delegators,
          ({ agent, amount }) => [agents.encode([agent]), [amount]],
        )
        const mismatched = ledgers.count(
          "agents with incorrect delegated stake totals",
          ({ total_delegated }, key) =>
            total_delegated !== (totals.get(agents.encode(key))[0] ?? 0n),
        )
        const overlapping = delegations.count(
          "accounts that are both delegation agents and delegators",
          (_, key) => ledgers.has(key),
        )
        const invalid = delegations.count(
          "delegations with zero stake or missing agents",
          ({ agent, amount }) => amount === 0n || !ledgers.has([agent]),
        )
        return computed("delegated staking integrity", () =>
          expect({
            mismatchedAgentTotals: mismatched.get(),
            overlappingAccounts: overlapping.get(),
            invalidDelegations: invalid.get(),
          }).toEqual({
            mismatchedAgentTotals: 0,
            overlappingAccounts: 0,
            invalidDelegations: 0,
          }),
        )
      },
    }
  },
)

export const delegatedStakingHoldCoverage = defineProfiledCheck(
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
        "Delegation hold semantics are unreviewed for this runtime",
      )
    const { Balances, DelegatedStaking } = assetHubStorage.entries
    const delegators = keyedStorage(
      DelegatedStaking.Delegators.resolve(runtime, codecs),
    )
    const holds = keyedStorage(Balances.Holds.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [delegators.prefix, holds.prefix] },
      build({ storage, computed }) {
        const delegations = storage.map(delegators)
        const backing = storage.groupSums(
          "delegation holds by account",
          { ...holds, decodeKey: (key) => key },
          (records, key) => {
            let amount = 0n
            let count = 0n
            for (const record of records) {
              if (
                record.id.type === "DelegatedStaking" &&
                record.id.value.type === "StakingDelegation"
              ) {
                amount += record.amount
                count++
              }
            }
            if (count === 0n) return null
            const [account] = holds.decodeKey(key)
            return [account, [amount, count]]
          },
        )
        const mismatched = delegations.filter(
          "delegations without matching native holds",
          ({ amount }, [account]) => {
            const [held = 0n, count = 0n] = backing.get(account)
            return held !== amount || count > 1n
          },
        )
        const mismatchCount = mismatched.count("delegation hold mismatches")
        const orphaned = computed(
          "native delegation holds without delegations",
          () => {
            const accounts: string[] = []
            for (const account of backing.keys()) {
              if (delegations.has([account])) continue
              const [held = 0n, count = 0n] = backing.get(account)
              if (held > 0n || count > 1n) accounts.push(account)
            }
            return accounts
          },
        )
        return computed("delegation hold coverage", () => {
          const orphans = orphaned.get()
          const count = mismatchCount.get() + orphans.length
          const sampleLimit = 5
          return expect(count).toEqual(0, () => ({
            details: {
              count,
              truncated: count > sampleLimit,
              accounts: [
                ...Iterator.from(mismatched.keys()).map(([account]) => account),
                ...orphans,
              ]
                .sort()
                .slice(0, sampleLimit)
                .map((account) => {
                  const [held = 0n, holdCount = 0n] = backing.get(account)
                  return {
                    account,
                    expected: (
                      delegations.get([account])?.amount ?? 0n
                    ).toString(),
                    held: held.toString(),
                    holdCount: Number(holdCount),
                  }
                }),
            },
          }))
        })
      },
    }
  },
)
