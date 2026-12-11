import { coretime } from "../../.papi/descriptors/dist/index.js"
import { coretimeGenesis } from "../../src/chain/polkadot-genesis.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"

export default checksFor(
  coretimeGenesis,
  await balanceReasonChecks(coretime, coretimeGenesis),
)
