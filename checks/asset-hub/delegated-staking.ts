import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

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
