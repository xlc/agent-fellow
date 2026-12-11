import { expect } from "../../src/invariants/expect.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"

const check = assetHubStorage.checks()

function issuanceCheck(id: string, level: "warning" | "error", limit: bigint) {
  return check(
    { id, message: "Fixture issuance exceeds its limit", level },
    ({ Balances }) => {
      const issuance = Balances.TotalIssuance()
      return () => expect(issuance()).toBeLessThan(limit)
    },
  )
}

export default [
  issuanceCheck("reported-issuance", "error", 1n),
  issuanceCheck("issuance-warning", "warning", 6n),
]
