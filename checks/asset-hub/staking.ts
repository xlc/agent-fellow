import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameCheck, frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const { entries } = assetHubStorage
const stakingLockId = "0x7374616b696e6720"

export const stakingBonds = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Bonded, Ledger, Payee, VirtualStakers } = entries.Staking
    const bonded = keyedStorage(Bonded.resolve(runtime, codecs))
    const ledgers = keyedStorage(Ledger.resolve(runtime, codecs))
    const payees = keyedStorage(Payee.resolve(runtime, codecs))
    const virtual = keyedStorage(VirtualStakers.resolve(runtime, codecs))
    const holds = keyedStorage(entries.Balances.Holds.resolve(runtime, codecs))
    const locks = keyedStorage(entries.Balances.Locks.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          bonded.prefix,
          ledgers.prefix,
          payees.prefix,
          virtual.prefix,
          holds.prefix,
          locks.prefix,
        ],
      },
      build({ storage, computed }) {
        const controllers = storage.map(bonded)
        const ledgerRows = storage.map(ledgers)
        const rewardAccounts = storage.map(payees)
        const virtualStakers = storage.map(virtual)
        const lockRows = storage.map(locks)
        const stakingHolds = storage.groupSums(
          "native staking holds by account",
          { ...holds, decodeKey: (key) => key },
          (records, key) => {
            const amount =
              records.find(
                ({ id }) =>
                  id.type === "Staking" && id.value.type === "Staking",
              )?.amount ?? 0n
            if (amount === 0n) return null
            const [account] = holds.decodeKey(key)
            return [account, [amount]]
          },
        )
        const missingReferences = controllers.count(
          "bonded stashes without matching ledgers and payees",
          (controller, [stash]) =>
            ledgerRows.get([controller])?.stash !== stash ||
            !rewardAccounts.has([stash]),
        )
        const orphanLedgers = ledgerRows.count(
          "ledgers without their bonded stash",
          ({ stash }, [controller]) => controllers.get([stash]) !== controller,
        )
        const orphanPayees = rewardAccounts.count(
          "payees without a bonded stash",
          (_, key) => !controllers.has(key),
        )
        const mismatchedBacking = controllers.count(
          "direct staking balances that differ from ledger totals",
          (controller, key) => {
            if (virtualStakers.has(key)) return false
            const [stash] = key
            const ledger = ledgerRows.get([controller])
            if (ledger?.stash !== stash) return false
            const [held = 0n] = stakingHolds.get(stash)
            const locked = (lockRows.get(key) ?? []).reduce(
              (total, { id, amount }) =>
                id === stakingLockId ? total + amount : total,
              0n,
            )
            if (locked > held) return ledger.total !== locked
            return ledger.total !== held
          },
        )
        const virtualHolds = virtualStakers.count(
          "virtual stakers with a native staking hold",
          (_, [account]) => (stakingHolds.get(account)[0] ?? 0n) > 0n,
        )
        const orphanedHolds = computed(
          "native staking holds without a bond",
          () => {
            let count = 0
            for (const account of stakingHolds.keys())
              if (!controllers.has([account])) count++
            return count
          },
        )
        return computed("staking bond integrity", () =>
          expect({
            missingReferences: missingReferences.get(),
            orphanedLedgers: orphanLedgers.get(),
            orphanedPayees: orphanPayees.get(),
            mismatchedBacking: mismatchedBacking.get(),
            virtualHolds: virtualHolds.get(),
            orphanedHolds: orphanedHolds.get(),
          }).toEqual({
            missingReferences: 0,
            orphanedLedgers: 0,
            orphanedPayees: 0,
            mismatchedBacking: 0,
            virtualHolds: 0,
            orphanedHolds: 0,
          }),
        )
      },
    }
  },
)

export const stakingRegistryCounts = frameCheck(
  "error",
  ({ Staking }) => {
    const validators = Staking.Validators.count(() => true)
    const nominators = Staking.Nominators.count(() => true)
    const virtual = Staking.VirtualStakers.count(() => true)
    const validatorCount = Staking.CounterForValidators()
    const nominatorCount = Staking.CounterForNominators()
    const virtualCount = Staking.CounterForVirtualStakers()
    return () =>
      expect({
        validators: validators(),
        nominators: nominators(),
        virtualStakers: virtual(),
      }).toEqual({
        validators: BigInt(validatorCount()),
        nominators: BigInt(nominatorCount()),
        virtualStakers: BigInt(virtualCount()),
      })
  },
  profile,
)

const budgetRecipients = new Set([
  "buffer",
  "staker_rewards",
  "validator_incentive",
])

export const dapBudgetRecipients = frameCheck(
  "error",
  ({ Dap }) => {
    const allocations = Dap.BudgetAllocation()
    return () =>
      expect(
        allocations().every(([key]) =>
          budgetRecipients.has(Buffer.from(key).toString("utf8")),
        ),
      ).toEqual(true)
  },
  profile,
)
