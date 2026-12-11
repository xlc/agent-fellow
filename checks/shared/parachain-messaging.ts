import { isDeepStrictEqual } from "node:util"
import { polkadotParachains } from "../../src/chain/polkadot-genesis.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameCheck, frameProfile } from "./frame-check.ts"

const profile = { chains: polkadotParachains }
const u32Max = 0xffff_ffff

export const unincludedSegmentBandwidth = frameCheck(
  "error",
  ({ ParachainSystem }) => {
    const ancestors = ParachainSystem.UnincludedSegment()
    const tracker = ParachainSystem.AggregatedUnincludedSegment()
    return () => {
      let messages = 0
      let bytes = 0
      const hrmp = new Map<number, { msg_count: number; total_bytes: number }>()
      for (const { used_bandwidth: used } of ancestors()) {
        messages = Math.min(messages + used.ump_msg_count, u32Max)
        bytes = Math.min(bytes + used.ump_total_bytes, u32Max)
        for (const [recipient, page] of used.hrmp_outgoing) {
          if (page.msg_count === 0 && page.total_bytes === 0) continue
          const previous = hrmp.get(recipient)
          hrmp.set(recipient, {
            msg_count: Math.min(
              (previous?.msg_count ?? 0) + page.msg_count,
              u32Max,
            ),
            total_bytes: Math.min(
              (previous?.total_bytes ?? 0) + page.total_bytes,
              u32Max,
            ),
          })
        }
      }
      const recorded = tracker()?.used_bandwidth
      const channels = new Map(
        recorded?.hrmp_outgoing.filter(
          ([, update]) => update.msg_count || update.total_bytes,
        ),
      )
      return expect({
        umpMessages: recorded?.ump_msg_count ?? 0,
        umpBytes: recorded?.ump_total_bytes ?? 0,
        hrmpMatches: isDeepStrictEqual(channels, hrmp),
      }).toEqual({ umpMessages: messages, umpBytes: bytes, hrmpMatches: true })
    }
  },
  profile,
)

export const xcmpQueueThresholds = frameCheck(
  "error",
  ({ XcmpQueue }) => {
    const config = XcmpQueue.QueueConfig()
    return () => {
      const { resume_threshold, suspend_threshold, drop_threshold } = config()
      return expect({
        positiveResume: resume_threshold > 0,
        resumeBelowSuspend: resume_threshold < suspend_threshold,
        suspendAtMostDrop: suspend_threshold <= drop_threshold,
      }).toEqual({
        positiveResume: true,
        resumeBelowSuspend: true,
        suspendAtMostDrop: true,
      })
    }
  },
  profile,
)

export const xcmpOutboundPages = defineProfiledCheck(
  "error",
  { ...frameProfile, ...profile },
  (runtime, codecs) => {
    const { OutboundXcmpStatus, OutboundXcmpMessages } =
      assetHubStorage.entries.XcmpQueue
    const status = storageValue(OutboundXcmpStatus.resolve(runtime, codecs))
    const pages = keyedStorage(OutboundXcmpMessages.resolve(runtime, codecs))
    return {
      data: { keys: [status.address], mainTriePrefixes: [pages.prefix] },
      build({ storage, computed }) {
        const current = storage.value(status)
        const recipientRanges = computed(
          "XCMP recipient ranges",
          () =>
            new Map((current.get() ?? []).map((row) => [row.recipient, row])),
        )
        const counts = storage.groupSums(
          "XCMP outbound pages per recipient",
          pages,
          (_, [recipient]) => [pages.encode([recipient, 0]), [1n]],
        )
        const outOfRange = storage
          .map(pages)
          .count(
            "XCMP outbound pages outside their recipient range",
            (_, [recipient, page]) => {
              const window = recipientRanges.get().get(recipient)
              return (
                !window ||
                page < window.first_index ||
                page >= window.last_index
              )
            },
          )
        return computed("XCMP outbound page integrity", () => {
          const recipients = recipientRanges.get()
          let mismatchedCounts = 0
          for (const [recipient, { first_index, last_index }] of recipients) {
            const [count = 0n] = counts.get(pages.encode([recipient, 0]))
            // Distinct page keys within the range must fill it when their count matches.
            if (count !== BigInt(last_index - first_index)) mismatchedCounts++
          }
          return expect({
            uniqueRecipients: recipients.size === (current.get()?.length ?? 0),
            mismatchedCounts,
            pagesOutsideRange: outOfRange.get(),
          }).toEqual({
            uniqueRecipients: true,
            mismatchedCounts: 0,
            pagesOutsideRange: 0,
          })
        })
      },
    }
  },
)
