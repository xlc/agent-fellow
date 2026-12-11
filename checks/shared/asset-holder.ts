import type { assetHub, people } from "../../.papi/descriptors/dist/index.js"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { storageFor } from "../../src/invariants/papi-storage.ts"
import { hasRepeatedReasons } from "./balance-reasons.ts"
import { frameProfile } from "./frame-check.ts"

export async function assetHolderChecks(
  descriptor: typeof assetHub | typeof people,
  genesis: Hex,
) {
  const check = (await storageFor(descriptor)).checks({
    ...frameProfile,
    chains: [genesis],
  })
  return {
    assetHolderAmounts: check("error", ({ AssetsHolder }) => {
      const failures = AssetsHolder.Holds.count((holds) =>
        holds.some(({ amount }) => amount === 0n),
      )
      return () => expect(failures()).toEqual(0n)
    }),
    assetHolderReasons: check("error", ({ AssetsHolder }) => {
      const failures = AssetsHolder.Holds.count(hasRepeatedReasons)
      return () => expect(failures()).toEqual(0n)
    }),
  }
}
