import { z } from "zod"
import { polkadotParachains } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

const { entries } = assetHubStorage
const profile = { ...frameProfile, chains: polkadotParachains }
const positiveDuration = z.bigint().positive()

export const auraSlotTimestamp = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const duration = codecs.constant(
      runtime.installed,
      "Aura",
      "SlotDuration",
      (raw) => positiveDuration.parse(raw),
    )
    const slot = storageValue(entries.Aura.CurrentSlot.resolve(runtime, codecs))
    const timestamp = storageValue(
      entries.Timestamp.Now.resolve(runtime, codecs),
    )
    return {
      data: { keys: [slot.address, timestamp.address], mainTriePrefixes: [] },
      build({ storage, computed }) {
        const current = storage.value(slot)
        const now = storage.value(timestamp)
        return computed("Aura slot timestamp", () => {
          const time = now.get() ?? 0n
          const recorded = current.get() ?? 0n
          return expect(recorded).toEqual(
            time === 0n ? recorded : time / duration,
          )
        })
      },
    }
  },
)

export const collatorCandidateDepositsCovered = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const candidates = storageValue(
      entries.CollatorSelection.CandidateList.resolve(runtime, codecs),
    )
    const accounts = keyedStorage(
      entries.System.Account.resolve(runtime, codecs),
    )
    return {
      data: { keys: [candidates.address], mainTriePrefixes: [accounts.prefix] },
      build({ storage, computed }) {
        const list = storage.value(candidates)
        const balances = storage.map(accounts)
        return computed("collator deposit coverage", () => {
          const uncovered = (list.get() ?? []).filter(
            ({ who, deposit }) =>
              deposit > (balances.get([who])?.data.reserved ?? 0n),
          )
          return expect(uncovered.length).toEqual(0)
        })
      },
    }
  },
)
