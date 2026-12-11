import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const ConvictionVoting = assetHubStorage.entries.ConvictionVoting
const allAccounts = "0x"

export const convictionVotingRecords = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const votes = keyedStorage(
      ConvictionVoting.VotingFor.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [votes.prefix] },
      build({ storage, computed }) {
        const failures = storage.groupSums(
          "invalid conviction voting rows",
          votes,
          (record, [account]) => {
            if (record.type === "Delegating")
              return [
                allAccounts,
                [0n, record.value.target === account ? 1n : 0n],
              ]
            let previous = -1
            for (const [index] of record.value.votes) {
              if (previous >= index) return [allAccounts, [1n, 0n]]
              previous = index
            }
            return [allAccounts, [0n, 0n]]
          },
        )
        return computed("conviction vote ordering and delegation", () => {
          const [misordered = 0n, selfDelegations = 0n] =
            failures.get(allAccounts)
          return expect({ misordered, selfDelegations }).toEqual({
            misordered: 0n,
            selfDelegations: 0n,
          })
        })
      },
    }
  },
)

export const convictionClassLocks = assetHubStorage.checks(profile)(
  "error",
  ({ ConvictionVoting }) => {
    const failures = ConvictionVoting.ClassLocksFor.count(
      (locks) =>
        new Set(locks.map(([classId]) => classId)).size !== locks.length,
    )
    return () => expect(failures()).toEqual(0n)
  },
)
