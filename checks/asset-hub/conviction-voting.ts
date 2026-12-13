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

const votingLockId = "0x7079636f6e766f74"
const sampleLimit = 5

function classMaximum(locks: readonly (readonly [number, bigint])[] = []) {
  let maximum = 0n
  for (const [, amount] of locks) {
    if (amount > maximum) maximum = amount
  }
  return maximum
}

function votingLockAmounts(
  locks: readonly { id: string; amount: bigint }[] = [],
) {
  return locks
    .filter(({ id }) => id === votingLockId)
    .map(({ amount }) => amount)
}

export const convictionVotingLockCoverage = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { codeHash } = runtime.installed
    if (
      codeHash !== assetHubV271CodeHash &&
      codeHash !== polkadotV270CodeHash(assetHubGenesis)
    )
      throw new ChainError(
        "unsupported",
        "Conviction voting lock semantics are unreviewed for this runtime",
      )
    const classLocks = keyedStorage(
      ConvictionVoting.ClassLocksFor.resolve(runtime, codecs),
    )
    const balanceLocks = keyedStorage(
      assetHubStorage.entries.Balances.Locks.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [],
        mainTriePrefixes: [classLocks.prefix, balanceLocks.prefix],
      },
      build({ storage, computed }) {
        const classes = storage.map(classLocks)
        const balances = storage.map(balanceLocks)
        const mismatches = classes.filter(
          "class locks without matching native lock",
          (records, key) => {
            const amounts = votingLockAmounts(balances.get(key))
            return (
              amounts.length > 1 || (amounts[0] ?? 0n) !== classMaximum(records)
            )
          },
        )
        const orphans = balances.filter(
          "native voting locks without class records",
          (records, key) => {
            const amounts = votingLockAmounts(records)
            return (
              (amounts.length > 1 || (amounts[0] ?? 0n) > 0n) &&
              !classes.has(key)
            )
          },
        )
        const mismatchCount = mismatches.count("voting lock mismatches")
        const orphanCount = orphans.count("orphan voting locks")
        return computed("conviction voting lock coverage", () => {
          const count = mismatchCount.get() + orphanCount.get()
          return expect(count).toEqual(0, () => ({
            details: {
              count,
              truncated: count > sampleLimit,
              accounts: [...mismatches.keys(), ...orphans.keys()]
                .map(([account]) => account)
                .sort()
                .slice(0, sampleLimit)
                .map((account) => ({
                  account,
                  expected: classMaximum(classes.get([account])).toString(),
                  recorded: votingLockAmounts(balances.get([account])).map(
                    String,
                  ),
                })),
            },
          }))
        })
      },
    }
  },
)
export const convictionVotingReferendumTracks = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (runtime.installed.codeHash !== assetHubV271CodeHash)
      throw new ChainError(
        "unsupported",
        "Conviction voting track semantics are unreviewed for this runtime",
      )
    const votes = keyedStorage(
      ConvictionVoting.VotingFor.resolve(runtime, codecs),
    )
    const referenda = keyedStorage(
      assetHubStorage.entries.Referenda.ReferendumInfoFor.resolve(
        runtime,
        codecs,
      ),
    )
    return {
      data: { keys: [], mainTriePrefixes: [votes.prefix, referenda.prefix] },
      build({ storage, computed }) {
        const polls = storage.map(referenda)
        const ongoingTrack = (index: number) => {
          const poll = polls.get([index])
          return poll?.type === "Ongoing" ? poll.value.track : undefined
        }
        const invalid = storage.map(votes).filter(
          "votes in the wrong ongoing referendum track",
          (record, [, klass]) =>
            record.type === "Casting" &&
            record.value.votes.some(([index]) => {
              const track = ongoingTrack(index)
              return track !== undefined && track !== klass
            }),
        )
        const rows = invalid.count("voting rows with track mismatches")
        return computed("conviction voting referendum tracks", () => {
          const count = rows.get()
          return expect(count).toEqual(0, () => ({
            details: {
              count,
              truncated: count > sampleLimit,
              accounts: [...invalid.entries()]
                .sort(([[first, firstClass]], [[second, secondClass]]) =>
                  first < second
                    ? -1
                    : first > second
                      ? 1
                      : firstClass - secondClass,
                )
                .slice(0, sampleLimit)
                .map(([[account, votingClass], record]) => ({
                  account,
                  votingClass,
                  referenda:
                    record.type === "Casting"
                      ? record.value.votes
                          .flatMap(([index]) => {
                            const track = ongoingTrack(index)
                            return track !== undefined && track !== votingClass
                              ? [{ index, track }]
                              : []
                          })
                          .slice(0, sampleLimit)
                      : [],
                })),
            },
          }))
        })
      },
    }
  },
)
