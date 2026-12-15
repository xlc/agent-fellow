import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import { nativeReserveObligationsCovered } from "../shared/native-reserves.ts"
import * as consensus from "./consensus.ts"
import * as history from "./history.ts"
import * as messaging from "./messaging.ts"
import * as mmr from "./mmr.ts"
import {
  paraPendingAvailability,
  paraSessionValidatorGroups,
} from "./para-session-groups.ts"
import * as paras from "./paras.ts"
import * as stakingForwarding from "./staking-forwarding.ts"

export default checksFor(
  relayGenesis,
  await balanceReasonChecks(relay, relayGenesis),
  consensus,
  history,
  messaging,
  mmr,
  paras,
  stakingForwarding,
  {
    nativeReserveObligationsCovered,
    paraPendingAvailability,
    paraSessionValidatorGroups,
  },
)
