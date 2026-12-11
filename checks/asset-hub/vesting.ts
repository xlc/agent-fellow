import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import {
  defineProfiledCheck,
  defineStorageCheck,
} from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const { Vesting, Balances, ParachainSystem } = assetHubStorage.entries
const reviewedClockRuntime =
  "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
const vestingLockId = "0x76657374696e6720"
const maxBalance = (1n << 128n) - 1n

export const vestingScheduleBound = defineStorageCheck(
  "error",
  profile,
  (reads, runtime, codecs) => {
    const limit = codecs.u32Constant(
      runtime.installed,
      "Vesting",
      "MaxVestingSchedules",
    )
    const schedules = Vesting.Vesting.resolve(runtime, codecs)
    const oversized = reads.sum(
      "vesting schedule bound",
      schedules.prefix(),
      (bytes) => (schedules.decode(bytes).length > limit ? 1n : 0n),
    )
    return () => expect(oversized()).toEqual(0n)
  },
)

export const vestingLockCoverage = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    if (runtime.installed.codeHash !== reviewedClockRuntime)
      throw new ChainError(
        "unsupported",
        "Vesting clock is unreviewed for this runtime",
      )
    const schedules = keyedStorage(Vesting.Vesting.resolve(runtime, codecs))
    const locks = keyedStorage(Balances.Locks.resolve(runtime, codecs))
    const validation = ParachainSystem.ValidationData.resolve(runtime, codecs)
    const fallback = ParachainSystem.LastRelayChainBlockNumber.resolve(
      runtime,
      codecs,
    )
    const validationAddress = { childTrie: null, key: validation.key() }
    const fallbackAddress = { childTrie: null, key: fallback.key() }
    return {
      data: {
        keys: [validationAddress, fallbackAddress],
        mainTriePrefixes: [schedules.prefix, locks.prefix],
      },
      build({ storage, computed }) {
        const data = storage.value({
          address: validationAddress,
          codec: validation,
        })
        const last = storage.value({
          address: fallbackAddress,
          codec: fallback,
        })
        const height = computed(
          "vesting relay height",
          () => data.get()?.relay_parent_number ?? last.get() ?? 0,
        )
        const lockRows = storage.map(locks)
        const inadequate = storage
          .map(schedules)
          .count("vesting schedules with inadequate locks", (records, key) => {
            const relayHeight = height.get()
            let required = 0n
            for (const record of records) {
              const elapsed = BigInt(
                Math.max(0, relayHeight - record.starting_block),
              )
              const rate = record.per_block > 0n ? record.per_block : 1n
              const unlocked = elapsed * rate
              if (unlocked < record.locked) required += record.locked - unlocked
            }
            if (required > maxBalance) required = maxBalance
            const amount =
              lockRows.get(key)?.find(({ id }) => id === vestingLockId)
                ?.amount ?? 0n
            return amount < required
          })
        return computed("vesting locks cover the remaining schedules", () =>
          expect(inadequate.get()).toEqual(0),
        )
      },
    }
  },
)
