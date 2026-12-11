import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { assetHolderChecks } from "../shared/asset-holder.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import * as accounting from "./accounting.ts"
import * as assets from "./asset-sufficient-accounts.ts"
import * as migrations from "./migration-health.ts"

export default checksFor(
  assetHubGenesis,
  await balanceReasonChecks(assetHub, assetHubGenesis),
  await assetHolderChecks(assetHub, assetHubGenesis),
  assets,
  accounting,
  migrations,
)
