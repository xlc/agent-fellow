import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"

export default assetHubStorage.checks()("reported-issuance", ({ Balances }) => {
  const issuance = Balances.TotalIssuance()
  return () => {
    const amount = issuance()
    if (amount) return String(amount)
  }
})
