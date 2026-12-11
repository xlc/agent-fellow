import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage, storageFor } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const { entries } = await storageFor(collectives)
const profile = { ...frameProfile, chains: [collectivesGenesis] as const }
type RankedCollective = Pick<
  typeof entries.FellowshipCollective,
  "Members" | "MemberCount" | "IdToIndex" | "IndexToId"
>

function ranksCheck(pallet: RankedCollective) {
  return defineProfiledCheck("error", profile, (runtime, codecs) => {
    const members = keyedStorage(pallet.Members.resolve(runtime, codecs))
    const counts = keyedStorage(pallet.MemberCount.resolve(runtime, codecs))
    const idToIndex = keyedStorage(pallet.IdToIndex.resolve(runtime, codecs))
    const indexToId = keyedStorage(pallet.IndexToId.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          members.prefix,
          counts.prefix,
          idToIndex.prefix,
          indexToId.prefix,
        ],
      },
      build({ storage, computed }) {
        const ranks = storage.map(members)
        const memberCounts = storage.map(counts)
        const identifiers = storage.map(idToIndex)
        const indexes = storage.map(indexToId)
        const membersAtRank = storage.groupSums(
          "collective members by stored rank",
          members,
          (rank) => [counts.encode([rank]), [1n]],
        )
        const ranksByMember = storage.groupSums(
          "rank indexes by member",
          idToIndex,
          (_, [, account]) => [members.encode([account]), [1n]],
        )
        const indexesByRank = storage.groupSums(
          "indexed members by rank",
          indexToId,
          (_, [rank]) => [counts.encode([rank]), [1n]],
        )
        const missingIndex = identifiers.count(
          "member ids without matching index and rank",
          (index, [rank, account]) => {
            const highest = ranks.get([account])
            return (
              highest === undefined ||
              highest < rank ||
              indexes.get([rank, index]) !== account
            )
          },
        )
        const invalidIndex = indexes.count(
          "members outside the rank index or without reverse mapping",
          (account, [rank, index]) =>
            index >= (memberCounts.get([rank]) ?? 0) ||
            identifiers.get([rank, account]) !== index,
        )
        const incompleteMembers = ranks.count(
          "members with incomplete rank coverage",
          (rank, key) =>
            (ranksByMember.get(members.encode(key))[0] ?? 0n) !==
            BigInt(rank) + 1n,
        )
        const incorrectIndexCounts = memberCounts.count(
          "ranks with incorrect index coverage",
          (count, key) =>
            (indexesByRank.get(counts.encode(key))[0] ?? 0n) !== BigInt(count),
        )
        const incorrectRankCounts = computed("cumulative member counts", () => {
          const ranks = Array.from(membersAtRank.keys(), (key) => ({
            rank: counts.decodeKey(key)[0],
            count: membersAtRank.get(key)[0] ?? 0n,
          })).sort((a, b) => b.rank - a.rank)
          const highestRank = ranks[0]?.rank ?? -1
          const stored = Array.from(memberCounts.entries()).sort(
            ([[left]], [[right]]) => right - left,
          )
          let cumulative = 0n
          let cursor = 0
          let requiredRanks = highestRank + 1
          let mismatches = 0
          for (const [[rank], count] of stored) {
            let next = ranks[cursor]
            while (next !== undefined && next.rank >= rank) {
              cumulative += next.count
              next = ranks[++cursor]
            }
            if (rank <= highestRank) requiredRanks--
            if (BigInt(count) !== cumulative) mismatches++
          }
          return mismatches + requiredRanks
        })
        return computed("ranked collective integrity", () =>
          expect({
            incorrectRankCounts: incorrectRankCounts.get(),
            incorrectIndexCounts: incorrectIndexCounts.get(),
            incompleteMembers: incompleteMembers.get(),
            missingIndex: missingIndex.get(),
            invalidIndex: invalidIndex.get(),
          }).toEqual({
            incorrectRankCounts: 0,
            incorrectIndexCounts: 0,
            incompleteMembers: 0,
            missingIndex: 0,
            invalidIndex: 0,
          }),
        )
      },
    }
  })
}

function collectiveVotes(
  collective: "FellowshipCollective" | "AmbassadorCollective",
  referenda: "FellowshipReferenda" | "AmbassadorReferenda",
) {
  return defineProfiledCheck("error", profile, (runtime, codecs) => {
    const votes = keyedStorage(
      entries[collective].Voting.resolve(runtime, codecs),
    )
    const referendums = keyedStorage(
      entries[referenda].ReferendumInfoFor.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [votes.prefix, referendums.prefix] },
      build({ storage, computed }) {
        const polls = storage.map(referendums)
        const orphans = storage
          .map(votes)
          .count(
            "collective votes without a matching referendum",
            (_, [poll]) => !polls.has([poll]),
          )
        return computed("collective referendum vote coverage", () =>
          expect(orphans.get()).toEqual(0),
        )
      },
    }
  })
}

export const fellowshipVoteReferences = collectiveVotes(
  "FellowshipCollective",
  "FellowshipReferenda",
)
export const ambassadorVoteReferences = collectiveVotes(
  "AmbassadorCollective",
  "AmbassadorReferenda",
)

export const fellowshipRanks = ranksCheck(entries.FellowshipCollective)
export const ambassadorRanks = ranksCheck(entries.AmbassadorCollective)
export const secretaryRanks = ranksCheck(entries.SecretaryCollective)
