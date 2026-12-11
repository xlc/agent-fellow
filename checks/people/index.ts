import { people } from "../../.papi/descriptors/dist/index.js"
import { peopleGenesis } from "../../src/chain/polkadot-genesis.ts"
import { assetConversionPools } from "../shared/asset-conversion.ts"
import { assetHolderChecks } from "../shared/asset-holder.ts"
import { peopleLedgers } from "../shared/asset-ledger.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import * as identity from "./identity.ts"
import * as individuality from "./individuality.ts"

export default checksFor(
  peopleGenesis,
  await balanceReasonChecks(people, peopleGenesis),
  assetHolderChecks(peopleGenesis),
  { assetConversionPools },
  peopleLedgers,
  identity,
  individuality,
)
