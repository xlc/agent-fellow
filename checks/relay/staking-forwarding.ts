import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { accountsAreOrdered } from "../shared/account-order.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { numericFrequencies } from "../shared/numeric-frequencies.ts"

const profile = { ...frameProfile, chains: [relayGenesis] as const }
const { checks, entries } = await storageFor(relay)

export const forwardedValidatorOrder = checks(profile)(
  "error",
  ({ StakingAhClient }) => {
    const validatorSet = StakingAhClient.ValidatorSet()
    return () =>
      expect(accountsAreOrdered(validatorSet()?.[1] ?? [])).toEqual(true)
  },
)

export const offenceForwardingPages = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { OffenceSendQueueCursor, OffenceSendQueueOffences } =
      entries.StakingAhClient
    const cursor = storageValue(OffenceSendQueueCursor.resolve(runtime, codecs))
    const pages = keyedStorage(
      OffenceSendQueueOffences.resolve(runtime, codecs),
    )
    return {
      data: { keys: [cursor.address], mainTriePrefixes: [pages.prefix] },
      build({ storage, computed }) {
        const last = storage.value(cursor)
        const active = storage.map(pages)
        const count = active.count("offence forwarding queue pages")
        const ids = numericFrequencies(
          active,
          "last offence forwarding page",
          (_, [index]) => index,
        )
        return computed("offence forwarding page coverage", () => {
          const end = last.get() ?? 0
          const { maximum } = ids.get()
          return expect({
            cursor: end,
            contiguousPages:
              maximum === undefined || count.get() === maximum + 1,
          }).toEqual({ cursor: maximum ?? 0, contiguousPages: true })
        })
      },
    }
  },
)
