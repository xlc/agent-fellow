import { assetHubGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import { keyedStorage } from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameCheck, frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [assetHubGenesis] as const }
const { entries } = assetHubStorage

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
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          bonded.prefix,
          ledgers.prefix,
          payees.prefix,
          virtual.prefix,
          holds.prefix,
        ],
      },
      build({ storage, computed }) {
        const controllers = storage.map(bonded)
        const ledgerRows = storage.map(ledgers)
        const rewardAccounts = storage.map(payees)
        const virtualStakers = storage.map(virtual)
        const holdRows = storage.map(holds)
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
        const mismatchedHolds = controllers.count(
          "native staking holds that differ from ledger totals",
          (controller, key) => {
            if (virtualStakers.has(key)) return false
            const ledger = ledgerRows.get([controller])
            if (!ledger) return false
            const held = (holdRows.get(key) ?? []).reduce(
              (total, { id, amount }) =>
                id.type === "Staking" && id.value.type === "Staking"
                  ? total + amount
                  : total,
              0n,
            )
            return ledger.total !== held
          },
        )
        return computed("staking bond integrity", () =>
          expect({
            missingReferences: missingReferences.get(),
            orphanedLedgers: orphanLedgers.get(),
            orphanedPayees: orphanPayees.get(),
            mismatchedHolds: mismatchedHolds.get(),
          }).toEqual({
            missingReferences: 0,
            orphanedLedgers: 0,
            orphanedPayees: 0,
            mismatchedHolds: 0,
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
  {
    ...profile,
    guard(runtime, codecs) {
      if (
        runtime.installed.codeHash !==
        "0x5b3096591215e8965fcd3a1b20ebe4d982443dcc6262021bd597cdd84d4bd136"
      )
        throw new ChainError(
          "unsupported",
          "DAP budget recipients are unreviewed for this runtime",
        )
      return frameProfile.guard(runtime, codecs)
    },
  },
)
