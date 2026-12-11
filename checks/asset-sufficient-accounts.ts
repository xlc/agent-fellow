import { assetHubCheck } from "../src/runtime/polkadot.ts"

export default assetHubCheck("asset-sufficient-accounts", ({ Assets }) => {
  const excess = Assets.Asset.count(
    ({ accounts, sufficients, status }) =>
      status.type !== "Destroying" && sufficients > accounts,
  )
  return () => {
    const n = excess()
    if (n)
      return `${n} trust-backed assets report more sufficient accounts than total accounts`
  }
})
