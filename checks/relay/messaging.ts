import { relay } from "../../.papi/descriptors/dist/index.js"
import { relayGenesis } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import { findingFingerprint } from "../../src/invariants/finding-fingerprint.ts"
import {
  keyedStorage,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { frameProfile } from "../shared/frame-check.ts"

const profile = { ...frameProfile, chains: [relayGenesis] as const }
const { entries } = await storageFor(relay)

function validChannelIndex(
  peers: readonly number[],
  hasChannel: (peer: number) => boolean,
) {
  return peers.every(
    (peer, index) => peer > (peers[index - 1] ?? -1) && hasChannel(peer),
  )
}

export const downwardMessagePages = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const {
      DownwardMessageQueueMeta,
      DownwardMessageQueuePages,
      DownwardMessageQueueLazyDelete,
    } = entries.Dmp
    const meta = keyedStorage(DownwardMessageQueueMeta.resolve(runtime, codecs))
    const pages = keyedStorage(
      DownwardMessageQueuePages.resolve(runtime, codecs),
    )
    const lazyDelete = keyedStorage(
      DownwardMessageQueueLazyDelete.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [],
        mainTriePrefixes: [meta.prefix, pages.prefix, lazyDelete.prefix],
      },
      build({ storage, computed }) {
        const queues = storage.map(meta)
        const deletions = storage.map(lazyDelete)
        const reversed = queues.count(
          "downward message queues with reversed bounds",
          ({ first_full, first_free }) => first_full > first_free,
        )
        const required = queues.sum(
          "expected active downward message pages",
          ({ first_full, first_free }) =>
            first_full <= first_free ? first_free - first_full : 0n,
        )
        const reversedDeletions = deletions.count(
          "downward message lazy deletions with reversed bounds",
          ([first, last]) =>
            first !== undefined && last !== undefined && first > last,
        )
        const totals = storage
          .map(pages)
          .reduceIncremental("downward message page counts", {
            initial: () => ({ activePages: 0, orphanedPages: 0 }),
            project(
              _,
              [id, index],
            ): "activePages" | "orphanedPages" | undefined {
              const queue = queues.get([id])
              if (
                queue &&
                index >= queue.first_full &&
                index < queue.first_free
              )
                return "activePages"

              const [first, last] = deletions.get([id]) ?? []
              if (first === undefined || last === undefined)
                return "orphanedPages"
              if (index < first || index >= last) return "orphanedPages"
            },
            add: (counts, kind) =>
              kind ? { ...counts, [kind]: counts[kind] + 1 } : counts,
            remove: (counts, kind) =>
              kind ? { ...counts, [kind]: counts[kind] - 1 } : counts,
          })
        return computed("downward message page coverage", () => {
          const { activePages, orphanedPages } = totals.get()
          // Each distinct page can fill only its own queue's range.
          return expect({
            reversedRanges: reversed.get(),
            reversedLazyDeleteRanges: reversedDeletions.get(),
            activePages: BigInt(activePages),
            orphanedPages,
          }).toEqual({
            reversedRanges: 0,
            reversedLazyDeleteRanges: 0,
            activePages: required.get(),
            orphanedPages: 0,
          })
        })
      },
    }
  },
)

export const hrmpChannels = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const {
      HrmpChannels,
      HrmpIngressChannelsIndex,
      HrmpEgressChannelsIndex,
      HrmpChannelContents,
    } = entries.Hrmp
    const channels = keyedStorage(HrmpChannels.resolve(runtime, codecs))
    const ingress = keyedStorage(
      HrmpIngressChannelsIndex.resolve(runtime, codecs),
    )
    const egress = keyedStorage(
      HrmpEgressChannelsIndex.resolve(runtime, codecs),
    )
    const contents = keyedStorage(HrmpChannelContents.resolve(runtime, codecs))
    return {
      data: {
        keys: [],
        mainTriePrefixes: [
          channels.prefix,
          ingress.prefix,
          egress.prefix,
          contents.prefix,
        ],
      },
      build({ storage, computed }) {
        const open = storage.map(channels)
        const incoming = storage.map(ingress)
        const outgoing = storage.map(egress)
        const inbound = incoming.map(
          "HRMP senders per recipient",
          (senders) => new Set(senders),
        )
        const outbound = outgoing.map(
          "HRMP recipients per sender",
          (recipients) => new Set(recipients),
        )
        const invalidIngress = incoming.count(
          "invalid HRMP ingress indexes",
          (senders, [recipient]) =>
            !validChannelIndex(senders, (sender) =>
              open.has([{ sender, recipient }]),
            ),
        )
        const invalidEgress = outgoing.count(
          "invalid HRMP egress indexes",
          (recipients, [sender]) =>
            !validChannelIndex(recipients, (recipient) =>
              open.has([{ sender, recipient }]),
            ),
        )
        const unindexed = open.count(
          "open HRMP channels without both indexes",
          (_, [{ sender, recipient }]) =>
            !inbound.get([recipient])?.has(sender) ||
            !outbound.get([sender])?.has(recipient),
        )
        const sizes = storage
          .map(contents)
          .map("HRMP channel message counts and payload bytes", (messages) => ({
            count: messages.length,
            bytes: messages.reduce(
              (total, { data }) => total + data.byteLength,
              0,
            ),
          }))
        const invalidContents = sizes.count(
          "empty HRMP contents or contents without an open channel",
          ({ count }, key) => count === 0 || !open.has(key),
        )
        const wrongSizes = open.count(
          "HRMP channels with mismatched message statistics",
          ({ msg_count, total_size }, key) => {
            const queued = sizes.get(key)
            return (
              msg_count !== (queued?.count ?? 0) ||
              total_size !== (queued?.bytes ?? 0)
            )
          },
        )
        return computed("HRMP channel integrity", () =>
          expect({
            invalidIngress: invalidIngress.get(),
            invalidEgress: invalidEgress.get(),
            unindexedChannels: unindexed.get(),
            channelsWithWrongTotals: wrongSizes.get(),
            invalidChannelContents: invalidContents.get(),
          }).toEqual({
            invalidIngress: 0,
            invalidEgress: 0,
            unindexedChannels: 0,
            channelsWithWrongTotals: 0,
            invalidChannelContents: 0,
          }),
        )
      },
    }
  },
)

export const hrmpOpenRequests = defineProfiledCheck(
  "error",
  profile,
  (runtime, codecs) => {
    const {
      HrmpOpenChannelRequestsList,
      HrmpOpenChannelRequests,
      HrmpOpenChannelRequestCount,
    } = entries.Hrmp
    const list = storageValue(
      HrmpOpenChannelRequestsList.resolve(runtime, codecs),
    )
    const requests = keyedStorage(
      HrmpOpenChannelRequests.resolve(runtime, codecs),
    )
    const counts = keyedStorage(
      HrmpOpenChannelRequestCount.resolve(runtime, codecs),
    )
    return {
      data: {
        keys: [list.address],
        mainTriePrefixes: [requests.prefix, counts.prefix],
      },
      build({ storage, computed }) {
        const pending = storage.map(requests)
        const queued = storage.value(list)
        const listed = computed(
          "listed HRMP request keys",
          () =>
            new Set(
              (queued.get() ?? []).map((channel) => requests.encode([channel])),
            ),
        )
        const unlisted = pending.count(
          "unlisted HRMP requests",
          (_, key) => !listed.get().has(requests.encode(key)),
        )
        const calculated = storage.groupSums(
          "HRMP requests per sender",
          requests,
          (_, [{ sender }]) => [counts.encode([sender]), [1n]],
        )
        const recorded = storage.map(counts)
        return computed("HRMP open request integrity", () => {
          const missing = new Set(calculated.keys())
          const differences: [number, string | null, string][] = []
          for (const [key, count] of recorded.entries()) {
            const sender = counts.encode(key)
            const present = missing.delete(sender)
            const difference = BigInt(count) - (calculated.get(sender)[0] ?? 0n)
            if (!present || difference !== 0n)
              differences.push([key[0], "recorded", difference.toString()])
          }
          for (const sender of missing) {
            const [paraId] = counts.decodeKey(sender)
            differences.push([
              paraId,
              null,
              (calculated.get(sender)[0] ?? 0n).toString(),
            ])
          }
          const list = queued.get() ?? []
          const findings = {
            unlistedRequests: unlisted.get(),
            unbackedListEntries: list.filter(
              (channel) => !pending.has([channel]),
            ).length,
            duplicateListEntries: list.length - listed.get().size,
            sendersWithWrongCounts: differences.length,
          }
          return expect(findings).toEqual(
            {
              unlistedRequests: 0,
              unbackedListEntries: 0,
              duplicateListEntries: 0,
              sendersWithWrongCounts: 0,
            },
            () =>
              findings.unlistedRequests ||
              findings.unbackedListEntries ||
              findings.duplicateListEntries
                ? {}
                : { fingerprint: findingFingerprint(differences) },
          )
        })
      },
    }
  },
)
