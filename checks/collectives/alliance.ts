import { AccountId } from "@polkadot-api/substrate-bindings"
import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [collectivesGenesis] as const }
const { entries, checks } = await storageFor(collectives)
const accountId = AccountId(0)

export const allianceProposalHolds = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const tickets = keyedStorage(
      entries.AllianceMotion.CostOf.resolve(runtime, codecs),
    )
    const holds = keyedStorage(entries.Balances.Holds.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [tickets.prefix, holds.prefix] },
      build({ storage, computed }) {
        const required = storage.groupSums(
          "Alliance proposal costs by owner",
          tickets,
          ([owner, amount]) => [holds.encode([owner]), [amount]],
        )
        const recorded = storage.groupSums(
          "Alliance proposal holds by owner",
          holds,
          (reasons, key) => {
            let amount = 0n
            for (const { id, amount: held } of reasons) {
              if (
                id.type === "AllianceMotion" &&
                id.value.type === "ProposalSubmission"
              )
                amount += held
            }
            return [holds.encode(key), [amount]]
          },
        )
        return computed("Alliance proposal hold coverage", () => {
          const owners = new Set([...required.keys(), ...recorded.keys()])
          let mismatched = 0
          for (const key of owners) {
            if ((required.get(key)[0] ?? 0n) !== (recorded.get(key)[0] ?? 0n))
              mismatched++
          }
          return expect(mismatched).toEqual(0)
        })
      },
    }
  },
)

function ordered(accounts: readonly string[], strict: boolean) {
  const limit = strict ? -1 : 0
  let previous: Uint8Array | undefined
  for (const account of accounts) {
    const current = accountId.enc(account)
    if (previous && Buffer.compare(previous, current) > limit) return false
    previous = current
  }
  return true
}

export const allianceMembership = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Members, RetiringMembers, DepositOf } = entries.Alliance
    const roles = Members.resolve(runtime, codecs)
    const fellows = storageValue(roles, { type: "Fellow", value: undefined })
    const allies = storageValue(roles, { type: "Ally", value: undefined })
    const retiring = storageValue(roles, { type: "Retiring", value: undefined })
    const notices = keyedStorage(RetiringMembers.resolve(runtime, codecs))
    const deposits = keyedStorage(DepositOf.resolve(runtime, codecs))
    return {
      data: {
        keys: [fellows.address, allies.address, retiring.address],
        mainTriePrefixes: [notices.prefix, deposits.prefix],
      },
      build({ storage, computed }) {
        const fellowMembers = storage.value(fellows)
        const allyMembers = storage.value(allies)
        const retiredMembers = storage.value(retiring)
        const members = computed(
          "alliance membership by role",
          () =>
            [
              fellowMembers.get() ?? [],
              allyMembers.get() ?? [],
              retiredMembers.get() ?? [],
            ] as const,
        )
        const membership = computed(
          "alliance member ids",
          () => new Set(members.get().flat()),
        )
        const orphans = storage
          .map(deposits)
          .count(
            "alliance deposits without membership",
            (_, [account]) => !membership.get().has(account),
          )
        const noticeRows = storage.map(notices)
        const noticeCount = noticeRows.count("retirement notices")
        return computed("alliance role integrity", () => {
          const roles = members.get()
          const retiring = retiredMembers.get() ?? []
          return expect({
            uniqueMembership:
              membership.get().size ===
              roles.reduce((sum, role) => sum + role.length, 0),
            orderedRoles: roles.every((role) => ordered(role, true)),
            orphanDeposits: orphans.get(),
            retiringMatch:
              retiring.length === noticeCount.get() &&
              retiring.every((account) => noticeRows.has([account])),
          }).toEqual({
            uniqueMembership: true,
            orderedRoles: true,
            orphanDeposits: 0,
            retiringMatch: true,
          })
        })
      },
    }
  },
)

export const allianceMotionProposals = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Proposals, ProposalOf, Voting } = entries.AllianceMotion
    const active = storageValue(Proposals.resolve(runtime, codecs))
    const proposals = keyedStorage(ProposalOf.resolve(runtime, codecs))
    const votes = keyedStorage(Voting.resolve(runtime, codecs))
    return {
      data: {
        keys: [active.address],
        mainTriePrefixes: [proposals.prefix, votes.prefix],
      },
      build({ storage, computed }) {
        const activeHashes = storage.value(active)
        const proposalRows = storage.map(proposals)
        const votingRows = storage.map(votes)
        const proposalCount = proposalRows.count("alliance proposals")
        const voteCount = votingRows.count("alliance vote records")
        const voteConflicts = votingRows.count(
          "duplicate or conflicting alliance votes",
          ({ ayes, nays }) =>
            new Set([...ayes, ...nays]).size !== ayes.length + nays.length,
        )
        return computed("alliance proposals and votes", () => {
          const hashes = activeHashes.get() ?? []
          const allPresent = hashes.every(
            (hash) => proposalRows.has([hash]) && votingRows.has([hash]),
          )
          return expect({
            completeProposalSet:
              allPresent &&
              new Set(hashes).size === hashes.length &&
              proposalCount.get() === hashes.length &&
              voteCount.get() === hashes.length,
            voteConflicts: voteConflicts.get(),
          }).toEqual({ completeProposalSet: true, voteConflicts: 0 })
        })
      },
    }
  },
)

export const allianceMotionMembership = checks(profile)(
  "error",
  ({ AllianceMotion }) => {
    const members = AllianceMotion.Members()
    const prime = AllianceMotion.Prime()
    return () => {
      const roster = members()
      const primeMember = prime()
      return expect({
        ordered: ordered(roster, false),
        primeInRoster:
          primeMember === undefined || roster.includes(primeMember),
      }).toEqual({ ordered: true, primeInRoster: true })
    }
  },
)
