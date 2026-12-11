import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import { collectivesScheduler as schedulerIntegrity } from "../shared/scheduler.ts"
import * as alliance from "./alliance.ts"
import * as ranks from "./ranks.ts"

export default checksFor(
  collectivesGenesis,
  await balanceReasonChecks(collectives, collectivesGenesis),
  alliance,
  ranks,
  { schedulerIntegrity },
)
