import { assetHub, collectives } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "./frame-check.ts"
import { numericFrequencies } from "./numeric-frequencies.ts"

type TreasuryEntries = {
  Approvals: StorageEntry<[], readonly number[]>
  Proposals: StorageEntry<[number], unknown>
  SpendCount: StorageEntry<[], number>
  Spends: StorageEntry<[number], { valid_from: number; expire_at: number }>
}

function treasury(genesis: Hex, entries: TreasuryEntries) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      const { Approvals, Proposals, SpendCount, Spends } = entries
      const approvals = storageValue(Approvals.resolve(runtime, codecs))
      const counter = storageValue(SpendCount.resolve(runtime, codecs))
      const proposals = keyedStorage(Proposals.resolve(runtime, codecs))
      const spends = keyedStorage(Spends.resolve(runtime, codecs))
      return {
        data: {
          keys: [counter.address, approvals.address],
          mainTriePrefixes: [spends.prefix, proposals.prefix],
        },
        build({ storage, computed }) {
          const nextSpend = storage.value(counter)
          const approved = storage.value(approvals)
          const proposalRows = storage.map(proposals)
          const spendRows = storage.map(spends)
          const ids = numericFrequencies(
            spendRows,
            "greatest allocated spend ID",
            (_, [id]) => id,
          )
          const invalidWindows = spendRows.count(
            "spends without a payout window",
            ({ valid_from, expire_at }) => valid_from >= expire_at,
          )
          return computed("treasury integrity", () => {
            const { maximum } = ids.get()
            return expect({
              spendIdsAllocated:
                maximum === undefined || maximum < (nextSpend.get() ?? 0),
              invalidWindows: invalidWindows.get(),
              approvalsWithoutProposals: (approved.get() ?? []).filter(
                (id) => !proposalRows.has([id]),
              ).length,
            }).toEqual({
              spendIdsAllocated: true,
              invalidWindows: 0,
              approvalsWithoutProposals: 0,
            })
          })
        },
      }
    },
  )
}

const hub = (await storageFor(assetHub)).entries
const collectiveEntries = (await storageFor(collectives)).entries

export const assetHubTreasury = treasury(assetHubGenesis, hub.Treasury)
export const fellowshipTreasury = treasury(
  collectivesGenesis,
  collectiveEntries.FellowshipTreasury,
)
export const ambassadorTreasury = treasury(
  collectivesGenesis,
  collectiveEntries.AmbassadorTreasury,
)
