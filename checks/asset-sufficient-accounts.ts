import { expect } from "../src/monitor/index.ts"
import { assetHubCheck } from "../src/runtime/polkadot.ts"

export const assetSufficientAccounts = assetHubCheck(
  {
    id: "asset-sufficient-accounts",
    message:
      "Trust-backed assets report more sufficient accounts than total accounts",
    level: "error",
  },
  ({ Assets }) => {
    const excess = Assets.Asset.count(
      ({ accounts, sufficients, status }) =>
        status.type !== "Destroying" && sufficients > accounts,
    )
    return () => expect(excess()).toEqual(0n)
  },
)

export default [assetSufficientAccounts]
