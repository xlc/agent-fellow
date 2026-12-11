import { expect } from "../../src/invariants/expect.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"

const check = assetHubStorage.checks()

function issuanceCheck(level: "warning" | "error", limit: bigint) {
  return check(level, ({ Balances }) => {
    const issuance = Balances.TotalIssuance()
    return () => expect(issuance()).toBeLessThan(limit)
  })
}

export default {
  reportedIssuance: issuanceCheck("error", 1n),
  issuanceWarning: issuanceCheck("warning", 6n),
}
