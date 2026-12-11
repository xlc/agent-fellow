import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/monitor/index.ts"
import { frameCheck } from "../shared/frame-check.ts"

export const assetSufficientAccounts = frameCheck(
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
  { chains: [assetHubGenesis] },
)
