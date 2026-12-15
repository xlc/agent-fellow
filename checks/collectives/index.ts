import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import { nativeReserveObligationsCovered } from "../shared/native-reserves.ts"
import {
  ambassadorReferendaIntegrity,
  fellowshipReferendaIntegrity,
} from "../shared/referenda.ts"
import { collectivesScheduler as schedulerIntegrity } from "../shared/scheduler.ts"
import { ambassadorTreasury, fellowshipTreasury } from "../shared/treasury.ts"
import * as alliance from "./alliance.ts"
import * as membersAndSalary from "./members-and-salary.ts"
import * as ranks from "./ranks.ts"
import { referendaSchedulerAlarms } from "./referenda-alarms.ts"

export default checksFor(
  collectivesGenesis,
  await balanceReasonChecks(collectives, collectivesGenesis),
  alliance,
  membersAndSalary,
  ranks,
  {
    nativeReserveObligationsCovered,
    schedulerIntegrity,
    ambassadorTreasury,
    fellowshipTreasury,
    ambassadorReferendaIntegrity,
    fellowshipReferendaIntegrity,
    referendaSchedulerAlarms,
  },
)
