import { assetHub } from "../../.papi/descriptors/dist/index.js"
import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { assetConversionPools } from "../shared/asset-conversion.ts"
import { assetHolderChecks } from "../shared/asset-holder.ts"
import { assetHubLedgers } from "../shared/asset-ledger.ts"
import { balanceReasonChecks } from "../shared/balance-reasons.ts"
import { checksFor } from "../shared/checks-for.ts"
import { nativeReserveObligationsCovered } from "../shared/native-reserves.ts"
import { referendaIntegrity } from "../shared/referenda.ts"
import { assetHubScheduler as schedulerIntegrity } from "../shared/scheduler.ts"
import { assetHubTreasury as treasuryIntegrity } from "../shared/treasury.ts"
import * as accounting from "./accounting.ts"
import { aliasAccountMappings } from "./alias-accounts.ts"
import { assetPrecompileIndexes } from "./asset-precompiles.ts"
import * as assets from "./asset-sufficient-accounts.ts"
import * as bounties from "./bounties.ts"
import * as convictionVoting from "./conviction-voting.ts"
import {
  delegatedStakingAgentStakeCoverage,
  delegatedStakingHoldCoverage,
  delegatedStakingIntegrity,
} from "./delegated-staking.ts"
import * as electionChecks from "./election.ts"
import * as nftChecks from "./nft-ownership.ts"
import { nominationPoolsIntegrity } from "./nomination-pools.ts"
import { psmIntegrity } from "./psm.ts"
import * as reviveChecks from "./revive.ts"
import * as staking from "./staking.ts"
import * as vesting from "./vesting.ts"
import { stakingVoterMembership, voterListIntegrity } from "./voter-list.ts"

export default checksFor(
  assetHubGenesis,
  await balanceReasonChecks(assetHub, assetHubGenesis),
  assetHolderChecks(assetHubGenesis),
  { aliasAccountMappings, assetConversionPools },
  { assetPrecompileIndexes },
  assetHubLedgers,
  assets,
  bounties,
  accounting,
  nftChecks,
  vesting,
  convictionVoting,
  staking,
  reviveChecks,
  electionChecks,
  { stakingVoterMembership, voterListIntegrity },
  {
    delegatedStakingAgentStakeCoverage,
    delegatedStakingHoldCoverage,
    delegatedStakingIntegrity,
    nominationPoolsIntegrity,
    psmIntegrity,
  },
  { schedulerIntegrity, treasuryIntegrity, referendaIntegrity },
  { nativeReserveObligationsCovered },
)
