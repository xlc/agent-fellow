import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "./frame-check.ts"

export function assetBalanceCheck<K extends readonly unknown[]>(
  genesis: Hex,
  records: StorageEntry<K, readonly { amount: bigint }[]>,
  totals: StorageEntry<K, bigint>,
  summarize: (records: readonly { amount: bigint }[]) => bigint | undefined,
) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      const inputs = keyedStorage(records.resolve(runtime, codecs))
      const balances = keyedStorage(totals.resolve(runtime, codecs))
      return {
        data: { keys: [], mainTriePrefixes: [inputs.prefix, balances.prefix] },
        build({ storage, computed }) {
          const source = storage.map(inputs)
          const stored = storage.map(balances)
          const mismatches = source.count(
            "missing or different balances",
            (records, key) => summarize(records) !== stored.get(key),
          )
          const orphans = stored.count(
            "balances without records",
            (_, key) => !source.has(key),
          )
          return computed("asset balances", () =>
            expect([mismatches.get(), orphans.get()]).toEqual([0, 0]),
          )
        },
      }
    },
  )
}
