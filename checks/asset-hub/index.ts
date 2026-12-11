import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { checksFor } from "../shared/checks-for.ts"
import * as assets from "./asset-sufficient-accounts.ts"
import * as migrations from "./migration-health.ts"

export default checksFor(assetHubGenesis, assets, migrations)
