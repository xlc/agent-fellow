import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { assetBalanceCheck } from "../shared/asset-balance.ts"
import { hasRepeatedReasons } from "../shared/balance-reasons.ts"
import { frameProfile } from "../shared/frame-check.ts"

const check = assetHubStorage.checks({
  ...frameProfile,
  chains: [assetHubGenesis],
})

export const permanentIndexDeposits = check("error", ({ Indices }) => {
  const failures = Indices.Accounts.count(
    ([, deposit, permanent]) => permanent && deposit !== 0n,
  )
  return () => expect(failures()).toEqual(0n)
})

export const vestingScheduleAmounts = check("error", ({ Vesting }) => {
  const failures = Vesting.Vesting.count((schedules) =>
    schedules.some(
      ({ locked, per_block }) => locked === 0n || per_block === 0n,
    ),
  )
  return () => expect(failures()).toEqual(0n)
})

export const stakingLedgerTotal = check("error", ({ Staking }) => {
  const failures = Staking.Ledger.count(
    ({ active, total, unlocking }) =>
      total !== unlocking.reduce((sum, { value }) => sum + value, active),
  )
  return () => expect(failures()).toEqual(0n)
})

export const stakingEraBounds = check("error", ({ Staking }) => {
  const active = Staking.ActiveEra()
  const current = Staking.CurrentEra()
  return () => {
    const era = active()
    const limit = current()
    return expect(era?.index ?? 0).toBeLessThanOrEqual(
      limit ?? Number.MAX_SAFE_INTEGER,
    )
  }
})

export const delegatedStakingPendingSlash = check(
  "error",
  ({ DelegatedStaking }) => {
    const failures = DelegatedStaking.Agents.count(
      ({ pending_slash, total_delegated }) => pending_slash > total_delegated,
    )
    return () => expect(failures()).toEqual(0n)
  },
)

export const delegatedStakingUnclaimed = check(
  "error",
  ({ DelegatedStaking }) => {
    const failures = DelegatedStaking.Agents.count(
      ({ unclaimed_withdrawals, total_delegated }) =>
        unclaimed_withdrawals > total_delegated,
    )
    return () => expect(failures()).toEqual(0n)
  },
)

export const dapIssuanceClock = check("error", ({ Dap, Timestamp }) => {
  const last = Dap.LastIssuanceTimestamp()
  const now = Timestamp.Now()
  return () => expect(last()).toBeLessThanOrEqual(now())
})

export const dapAllocationTotal = check("error", ({ Dap }) => {
  const allocations = Dap.BudgetAllocation()
  return () => {
    const entries = allocations()
    const total = entries.reduce((sum, [, parts]) => sum + BigInt(parts), 0n)
    return expect(total).toEqual(entries.length ? 1_000_000_000n : 0n)
  }
})

export const incompleteSessionReportLeftover = check(
  "error",
  ({ StakingRcClient }) => {
    const report = StakingRcClient.IncompleteSessionReport()
    return () => expect(report()?.leftover ?? true).toEqual(true)
  },
)

export const assetFreezerReasons = check("error", ({ AssetsFreezer }) => {
  const failures = AssetsFreezer.Freezes.count(hasRepeatedReasons)
  return () => expect(failures()).toEqual(0n)
})

export const assetFreezerTotals = assetBalanceCheck(
  assetHubGenesis,
  assetHubStorage.entries.AssetsFreezer.Freezes,
  assetHubStorage.entries.AssetsFreezer.FrozenBalances,
  (records) => {
    let maximum: bigint | undefined
    for (const { amount } of records) {
      if (maximum === undefined || amount > maximum) maximum = amount
    }
    return maximum
  },
)
