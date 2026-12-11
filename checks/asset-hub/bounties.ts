import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { numericFrequencies } from "../shared/numeric-frequencies.ts"

const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const { entries } = assetHubStorage

function invalidFee({ fee, value }: { fee: bigint; value: bigint }) {
  return fee > 0n && fee >= value
}

function parentBounty([parent]: readonly number[]) {
  if (parent === undefined) throw new Error("Missing child bounty parent ID")
  return parent
}

export const bountyRegistry = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Bounties, BountyDescriptions, BountyCount, BountyApprovals } =
      entries.Bounties
    const bounties = keyedStorage(Bounties.resolve(runtime, codecs))
    const descriptions = keyedStorage(
      BountyDescriptions.resolve(runtime, codecs),
    )
    const approvals = storageValue(BountyApprovals.resolve(runtime, codecs))
    const counter = storageValue(BountyCount.resolve(runtime, codecs))
    return {
      data: {
        keys: [approvals.address, counter.address],
        mainTriePrefixes: [bounties.prefix, descriptions.prefix],
      },
      build({ storage, computed }) {
        const approved = storage.value(approvals)
        const next = storage.value(counter)
        const records = storage.map(bounties)
        const text = storage.map(descriptions)
        const allocations = numericFrequencies(
          records,
          "greatest allocated bounty ID",
          (_, [id]) => id,
        )
        const inaccurateFees = records.count(
          "bounty fees without a positive payout",
          invalidFee,
        )
        const missingDescription = records.count(
          "bounties without a description",
          (_, key) => !text.has(key),
        )
        const missingBounty = text.count(
          "descriptions without a bounty",
          (_, key) => !records.has(key),
        )
        return computed("bounty registry integrity", () => {
          const { maximum } = allocations.get()
          return expect({
            allocatedBountyIds:
              maximum === undefined || maximum < (next.get() ?? 0),
            invalidFees: inaccurateFees.get(),
            missingDescriptions: missingDescription.get(),
            orphanedDescriptions: missingBounty.get(),
            orphanedApprovals: (approved.get() ?? []).filter(
              (id) => !records.has([id]),
            ).length,
          }).toEqual({
            allocatedBountyIds: true,
            invalidFees: 0,
            missingDescriptions: 0,
            orphanedDescriptions: 0,
            orphanedApprovals: 0,
          })
        })
      },
    }
  },
)

export const childBountyRegistry = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const maximum = BigInt(
      codecs.u32Constant(
        runtime.installed,
        "ChildBounties",
        "MaxActiveChildBountyCount",
      ),
    )
    const { ChildBounties, ParentChildBounties } = entries.ChildBounties
    const children = keyedStorage(ChildBounties.resolve(runtime, codecs))
    const counts = keyedStorage(ParentChildBounties.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [children.prefix, counts.prefix] },
      build({ storage, computed }) {
        const fees = storage
          .map(children)
          .count("child bounty fees without a positive payout", invalidFee)
        const childrenByParent = storage.groupSums(
          "outstanding child bounties by parent",
          children,
          (_, key) => [counts.encode([parentBounty(key)]), [1n]],
        )
        const storedCounts = storage.map(counts)
        return computed("child bounty registry integrity", () => {
          let wrongCounts = 0
          let tooManyChildren = 0
          for (const key of childrenByParent.keys()) {
            const [count = 0n] = childrenByParent.get(key)
            if (count !== BigInt(storedCounts.get(counts.decodeKey(key)) ?? 0))
              wrongCounts++
            if (count > maximum) tooManyChildren++
          }
          for (const [key, recorded] of storedCounts.entries()) {
            if (
              recorded !== 0 &&
              childrenByParent.get(counts.encode(key)).length === 0
            )
              wrongCounts++
          }
          return expect({
            invalidFees: fees.get(),
            wrongParentCounts: wrongCounts,
            parentsAboveBound: tooManyChildren,
          }).toEqual({
            invalidFees: 0,
            wrongParentCounts: 0,
            parentsAboveBound: 0,
          })
        })
      },
    }
  },
)

export const multiAssetBountyRegistry = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const maximum = codecs.u32Constant(
      runtime.installed,
      "MultiAssetBounties",
      "MaxActiveChildBountyCount",
    )
    const {
      Bounties,
      BountyCount,
      ChildBounties,
      ChildBountiesPerParent,
      ChildBountiesValuePerParent,
    } = entries.MultiAssetBounties
    const parents = keyedStorage(Bounties.resolve(runtime, codecs))
    const counter = storageValue(BountyCount.resolve(runtime, codecs))
    const children = keyedStorage(ChildBounties.resolve(runtime, codecs))
    const counts = keyedStorage(ChildBountiesPerParent.resolve(runtime, codecs))
    const values = keyedStorage(
      ChildBountiesValuePerParent.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [counter.address],
        mainTriePrefixes: [
          parents.prefix,
          children.prefix,
          counts.prefix,
          values.prefix,
        ],
      },
      build({ storage, computed }) {
        const next = storage.value(counter)
        const bounties = storage.map(parents)
        const ids = numericFrequencies(
          bounties,
          "greatest allocated multi-asset bounty ID",
          (_, [id]) => id,
        )
        const uncoveredAmounts = storage
          .map(values)
          .count(
            "multi-asset child bounty value above parent value",
            (amount, key) => amount > (bounties.get(key)?.value ?? 0n),
          )
        const tooManyChildren = storage
          .map(counts)
          .count(
            "multi-asset child bounty count above configured bound",
            (count) => count > maximum,
          )
        const orphans = storage
          .map(children)
          .count(
            "multi-asset child bounties without a parent",
            (_, key) => !bounties.has([parentBounty(key)]),
          )
        return computed("multi-asset bounty registry integrity", () => {
          const { maximum } = ids.get()
          return expect({
            allocatedBountyIds:
              maximum === undefined || maximum < (next.get() ?? 0),
            parentsWithExcessValue: uncoveredAmounts.get(),
            parentsAboveBound: tooManyChildren.get(),
            childrenWithoutParents: orphans.get(),
          }).toEqual({
            allocatedBountyIds: true,
            parentsWithExcessValue: 0,
            parentsAboveBound: 0,
            childrenWithoutParents: 0,
          })
        })
      },
    }
  },
)
