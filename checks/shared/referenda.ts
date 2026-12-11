import { z } from "zod"
import { collectives } from "../../.papi/descriptors/dist/index.js"
import {
  assetHubGenesis,
  collectivesGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"
import { numericFrequencies } from "./numeric-frequencies.ts"
import { requirePolkadotV270 } from "./reference-runtimes.ts"

const collectiveEntries = (await storageFor(collectives)).entries
const assetHubReferenda = assetHubStorage.entries.Referenda
const trackTable = z.array(
  z.tuple([z.number().int().nonnegative(), z.unknown()]),
)
type ReferendumInfo = ReturnType<
  ReturnType<
    | typeof assetHubReferenda.ReferendumInfoFor.resolve
    | typeof collectiveEntries.FellowshipReferenda.ReferendumInfoFor.resolve
  >["decode"]
>

function referenda(
  pallet: "Referenda" | "FellowshipReferenda" | "AmbassadorReferenda",
) {
  const hub = pallet === "Referenda"
  const genesis = hub ? assetHubGenesis : collectivesGenesis
  const { ReferendumCount, ReferendumInfoFor, MetadataOf, TrackQueue } = hub
    ? assetHubReferenda
    : collectiveEntries[pallet]
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains: [genesis] },
    (runtime, codecs) => {
      requirePolkadotV270(
        genesis,
        runtime.installed.codeHash,
        "Referendum track configuration is unreviewed for this runtime",
      )
      const tracks = codecs.constant(
        runtime.installed,
        pallet,
        "Tracks",
        (raw) => new Set(trackTable.parse(raw).map(([id]) => id)),
      )
      const counter = storageValue(ReferendumCount.resolve(runtime, codecs))
      const polls = keyedStorage<[number], ReferendumInfo>(
        ReferendumInfoFor.resolve(runtime, codecs),
      )
      const metadata = keyedStorage(MetadataOf.resolve(runtime, codecs))
      const queue = keyedStorage<
        [number],
        readonly (readonly (bigint | number)[])[]
      >(TrackQueue.resolve(runtime, codecs))
      return {
        data: {
          keys: [counter.address],
          mainTriePrefixes: [polls.prefix, metadata.prefix, queue.prefix],
        },
        build({ storage, computed }) {
          const allocated = storage.value(counter)
          const records = storage.map(polls)
          const count = records.count("retained referenda")
          const ids = numericFrequencies(
            records,
            "greatest retained referendum ID",
            (_, [id]) => id,
          )
          const invalidTiming = records.count(
            "referenda with invalid confirmation timing",
            (poll) => {
              if (poll.type !== "Ongoing") return false
              const phase = poll.value.deciding
              return (
                phase?.confirming !== undefined &&
                phase.confirming <= phase.since
              )
            },
          )
          const invalidTrack = records.count(
            "referenda on unknown tracks",
            (poll) => poll.type === "Ongoing" && !tracks.has(poll.value.track),
          )
          const orphanMetadata = storage
            .map(metadata)
            .count(
              "metadata without a referendum",
              (_, key) => !records.has(key),
            )
          const orphanQueue = storage
            .map(queue)
            .count("track queues with missing referenda", (list) =>
              list.some(([id]) => typeof id !== "number" || !records.has([id])),
            )
          return computed("referendum integrity", () => {
            const next = allocated.get() ?? 0
            const { maximum } = ids.get()
            return expect({
              retainedReferenda: count.get(),
              retainedIdsAllocated: maximum === undefined || maximum < next,
              invalidConfirmationTiming: invalidTiming.get(),
              unknownTracks: invalidTrack.get(),
              orphanedMetadata: orphanMetadata.get(),
              queuesWithMissingReferenda: orphanQueue.get(),
            }).toEqual({
              retainedReferenda: next,
              retainedIdsAllocated: true,
              invalidConfirmationTiming: 0,
              unknownTracks: 0,
              orphanedMetadata: 0,
              queuesWithMissingReferenda: 0,
            })
          })
        },
      }
    },
  )
}

export const referendaIntegrity = referenda("Referenda")
export const fellowshipReferendaIntegrity = referenda("FellowshipReferenda")
export const ambassadorReferendaIntegrity = referenda("AmbassadorReferenda")
