import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [relayGenesis] as const }
const { entries, checks } = await storageFor(relay)

export const offenceReportReferences = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Reports, ConcurrentReportsIndex } = entries.Offences
    const reports = keyedStorage(Reports.resolve(runtime, codecs))
    const index = keyedStorage(ConcurrentReportsIndex.resolve(runtime, codecs))
    return {
      data: { keys: [], mainTriePrefixes: [reports.prefix, index.prefix] },
      build({ storage, computed }) {
        const records = storage.map(reports)
        const missing = storage
          .map(index)
          .count("offence slots with missing reports", (ids) =>
            ids.some((id) => !records.has([id])),
          )
        return computed("offence report integrity", () =>
          expect(missing.get()).toEqual(0),
        )
      },
    }
  },
)

export const historicalSessionRange = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { HistoricalSessions, StoredRange } = entries.Historical
    const sessions = keyedStorage(HistoricalSessions.resolve(runtime, codecs))
    const range = storageValue(StoredRange.resolve(runtime, codecs))
    return {
      data: { keys: [range.address], mainTriePrefixes: [sessions.prefix] },
      build({ storage, computed }) {
        const bounds = storage.value(range)
        const outside = storage
          .map(sessions)
          .count("historical sessions outside the stored range", (_, [id]) => {
            const [start, end] = bounds.get() ?? []
            if (start === undefined || end === undefined) return true
            return id < start || id >= end
          })
        return computed("historical session coverage", () =>
          expect(outside.get()).toEqual(0),
        )
      },
    }
  },
)

export const grandpaSetSessions = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const { Authorities, CurrentSetId, SetIdSession } = entries.Grandpa
    const authorities = storageValue(Authorities.resolve(runtime, codecs))
    const anchor = storageValue(CurrentSetId.resolve(runtime, codecs))
    const sessions = keyedStorage(SetIdSession.resolve(runtime, codecs))
    return {
      data: {
        keys: [anchor.address, authorities.address],
        mainTriePrefixes: [sessions.prefix],
      },
      build({ storage, computed }) {
        const active = storage.value(authorities)
        const current = storage.value(anchor)
        const rows = storage.map(sessions)
        const future = rows.count(
          "sessions for future GRANDPA sets",
          (_, [id]) => id > (current.get() ?? 0n),
        )
        return computed("GRANDPA set session coverage", () => {
          const id = current.get()
          const initialized =
            id !== undefined || (active.get()?.length ?? 0) > 0
          return expect({
            currentSetRecorded: !initialized || rows.has([id ?? 0n]),
            futureSets: future.get(),
          }).toEqual({ currentSetRecorded: true, futureSets: 0 })
        })
      },
    }
  },
)

export const parachainValidatorIndices = checks(profile)(
  "error",
  ({ ParasShared, Session }) => {
    const paraSession = ParasShared.CurrentSessionIndex()
    const indices = ParasShared.ActiveValidatorIndices()
    const session = Session.CurrentIndex()
    const validators = Session.Validators()
    return () => {
      if (paraSession() !== session()) return expect(true).toEqual(true)
      const active = indices()
      const count = validators().length
      return expect({
        unique: new Set(active).size === active.length,
        withinSession: active.every((index) => index < count),
      }).toEqual({ unique: true, withinSession: true })
    }
  },
)
