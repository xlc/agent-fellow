import { coretime } from "../../.papi/descriptors/dist/index.js"
import { coretimeGenesis } from "../../src/chain/polkadot-genesis.ts"
import { type Assertion, expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
} from "../../src/invariants/papi-storage.ts"
import {
  defineProfiledCheck,
  defineStorageCheck,
} from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [coretimeGenesis] as const }
const { checks, entries } = await storageFor(coretime)
const check = checks(profile)

function boundedList<T extends readonly unknown[]>(
  entry: StorageEntry<[], T>,
  limit: "MaxReservedCores" | "MaxAutoRenewals",
  evaluate: (items: T, maximum: number) => Assertion,
) {
  return defineStorageCheck("error", profile, (reads, runtime, codecs) => {
    const maximum = codecs.u32Constant(runtime.installed, "Broker", limit)
    const codec = entry.resolve(runtime, codecs)
    const read = reads.value({
      address: { childTrie: null, key: codec.key() },
      codec,
      whenMissing: () => codec.fallback as T,
    })
    return () => evaluate(read(), maximum)
  })
}

export const brokerReservationBound = boundedList(
  entries.Broker.Reservations,
  "MaxReservedCores",
  (reservations, maximum) =>
    expect(reservations.length).toBeLessThanOrEqual(maximum),
)

export const brokerAutoRenewals = boundedList(
  entries.Broker.AutoRenewals,
  "MaxAutoRenewals",
  (renewals, maximum) => {
    let previous = 0
    for (const { core } of renewals) {
      if (core < previous)
        return expect(previous).toBeLessThanOrEqual(core, {
          details: { field: "core" },
        })
      previous = core
    }
    return expect(renewals.length).toBeLessThanOrEqual(maximum)
  },
)

export const brokerSaleCapacity = check("error", ({ Broker }) => {
  const sale = Broker.SaleInfo()
  return () => {
    const current = sale()
    return expect(current?.cores_sold ?? 0).toBeLessThanOrEqual(
      current?.cores_offered ?? 0,
    )
  }
})

export const brokerRegions = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const regions = keyedStorage(
      entries.Broker.Regions.resolve(runtime, codecs),
    )
    return {
      data: { keys: [], mainTriePrefixes: [regions.prefix] },
      build({ storage, computed }) {
        const invalid = storage
          .map(regions)
          .count(
            "invalid regions",
            ({ end }, [{ begin, mask }]) =>
              end <= begin || mask === "0x00000000000000000000",
          )
        return computed("region validity", () =>
          expect(invalid.get()).toEqual(0),
        )
      },
    }
  },
)
