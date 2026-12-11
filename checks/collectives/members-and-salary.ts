import { collectives } from "../../.papi/descriptors/dist/index.js"
import { collectivesGenesis } from "../../src/chain/polkadot-genesis.ts"
import { ChainError } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"
import { numericFrequencies } from "../shared/numeric-frequencies.ts"
import { relayClock } from "../shared/relay-clock.ts"

const profile = { ...frameProfile, chains: [collectivesGenesis] as const }
const { entries } = await storageFor(collectives)
const relayClockRuntime =
  "0x94c5f0bab639b97b5b06a59bab8402309634a1d9a033f78fe29ad2c3cdaa0332"

function coreMembers(pallet: "FellowshipCore" | "AmbassadorCore") {
  return defineProfiledCheck("error", profile, (runtime, codecs) => {
    if (runtime.installed.codeHash !== relayClockRuntime)
      throw new ChainError(
        "unsupported",
        "Core fellowship clock is unreviewed for this runtime",
      )
    const { Member, MemberEvidence } = entries[pallet]
    const members = keyedStorage(Member.resolve(runtime, codecs))
    const evidence = keyedStorage(MemberEvidence.resolve(runtime, codecs))
    const { ValidationData, LastRelayChainBlockNumber } =
      entries.ParachainSystem
    const clock = relayClock(
      storageValue(ValidationData.resolve(runtime, codecs)),
      storageValue(LastRelayChainBlockNumber.resolve(runtime, codecs)),
    )
    return {
      data: {
        keys: clock.keys,
        mainTriePrefixes: [members.prefix, evidence.prefix],
      },
      build({ storage, computed }) {
        const currentHeight = clock.bind(storage)
        const membersById = storage.map(members)
        const latest = numericFrequencies(
          membersById,
          "latest member proof or promotion",
          (member) => Math.max(member.last_proof, member.last_promotion),
        )
        const orphans = storage
          .map(evidence)
          .count("evidence without a member", (_, key) => !membersById.has(key))
        return computed("core member records", () =>
          expect({
            evidenceWithoutMembers: orphans.get(),
            memberHistoryWithinBlock:
              (latest.get().maximum ?? 0) <= currentHeight(),
          }).toEqual({
            evidenceWithoutMembers: 0,
            memberHistoryWithinBlock: true,
          }),
        )
      },
    }
  })
}

function salary(
  pallet: "FellowshipSalary" | "AmbassadorSalary" | "SecretarySalary",
) {
  return defineProfiledCheck("error", profile, (runtime, codecs) => {
    const registration = codecs.u32Constant(
      runtime.installed,
      pallet,
      "RegistrationPeriod",
    )
    const { Claimant, Status } = entries[pallet]
    const claimants = keyedStorage(Claimant.resolve(runtime, codecs))
    const status = storageValue(Status.resolve(runtime, codecs))
    const height = storageValue(entries.System.Number.resolve(runtime, codecs))
    return {
      data: {
        keys: [status.address, height.address],
        mainTriePrefixes: [claimants.prefix],
      },
      build({ storage, computed }) {
        const currentStatus = storage.value(status)
        const currentHeight = storage.value(height)
        const latest = numericFrequencies(
          storage.map(claimants),
          "latest claimant cycle",
          ({ last_active }) => last_active,
        )
        return computed("salary cycle integrity", () => {
          const { maximum } = latest.get()
          const cycle = currentStatus.get()
          const height = currentHeight.get() ?? 0
          const withinPayout =
            cycle !== undefined && height >= cycle.cycle_start + registration
          return expect({
            claimantsWithinCycle:
              maximum === undefined ||
              (cycle !== undefined && maximum <= cycle.cycle_index),
            payoutsWithinBudget:
              !withinPayout || cycle.total_unregistered_paid <= cycle.budget,
          }).toEqual({ claimantsWithinCycle: true, payoutsWithinBudget: true })
        })
      },
    }
  })
}

export const fellowshipCoreMembers = coreMembers("FellowshipCore")
export const ambassadorCoreMembers = coreMembers("AmbassadorCore")
export const fellowshipSalaryCycle = salary("FellowshipSalary")
export const ambassadorSalaryCycle = salary("AmbassadorSalary")
export const secretarySalaryCycle = salary("SecretarySalary")
