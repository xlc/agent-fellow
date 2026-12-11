import { relay } from "../../.papi/descriptors/dist/index.js"
import {
  polkadotParachains,
  relayGenesis,
} from "../../src/chain/polkadot-genesis.ts"
import type { Hex } from "../../src/chain/source.ts"
import { expect } from "../../src/invariants/expect.ts"
import {
  keyedStorage,
  type StorageEntry,
  storageFor,
  storageValue,
} from "../../src/invariants/papi-storage.ts"
import { defineProfiledCheck } from "../../src/invariants/storage.ts"
import { assetHubStorage } from "../../src/runtime/asset-hub-storage.ts"
import { frameProfile } from "./frame-check.ts"

type Book<Origin> = {
  begin: number
  end: number
  count: number
  ready_neighbours?: { prev: Origin; next: Origin }
  message_count: bigint
}

type QueueEntries<Origin> = {
  BookStateFor: StorageEntry<[Origin], Book<Origin>>
  Pages: StorageEntry<[Origin, number], { remaining: number }>
  ServiceHead: StorageEntry<[], Origin>
}

function coversRing(
  links: ReadonlyMap<Hex, { prev: Hex; next: Hex }>,
  head: Hex | undefined,
) {
  if (head === undefined) return links.size === 0
  const visited = new Set<Hex>()
  let current = head
  while (!visited.has(current)) {
    const node = links.get(current)
    if (!node || links.get(node.next)?.prev !== current) return false
    visited.add(current)
    current = node.next
  }
  return current === head && visited.size === links.size
}

function messageQueue<Origin>(
  chains: readonly [Hex, ...Hex[]],
  { BookStateFor, Pages, ServiceHead }: QueueEntries<Origin>,
) {
  return defineProfiledCheck(
    "error",
    { ...frameProfile, chains },
    (runtime, codecs) => {
      const books = keyedStorage(BookStateFor.resolve(runtime, codecs))
      const pages = keyedStorage(Pages.resolve(runtime, codecs))
      const head = storageValue(ServiceHead.resolve(runtime, codecs))
      return {
        data: {
          keys: [head.address],
          mainTriePrefixes: [books.prefix, pages.prefix],
        },
        build({ storage, computed }) {
          const serviceHead = storage.value(head)
          const bookRows = storage.map(books)
          const bookKey = (origin: Origin) => books.encode([origin])
          const pageTotals = storage.groupSums(
            "remaining messages in retained pages",
            pages,
            ({ remaining }, [origin]) => [bookKey(origin), [BigInt(remaining)]],
          )
          const bookState = computed("message queue books", () => {
            const links = new Map<Hex, { prev: Hex; next: Hex }>()
            const totals = new Map<Hex, bigint>()
            let invalidBounds = 0
            for (const [[origin], book] of bookRows.entries()) {
              const key = bookKey(origin)
              const { begin, end, count, message_count, ready_neighbours } =
                book
              if (begin > end || end - begin > count) invalidBounds++
              if (message_count !== 0n) totals.set(key, message_count)
              if (ready_neighbours)
                links.set(key, {
                  prev: bookKey(ready_neighbours.prev),
                  next: bookKey(ready_neighbours.next),
                })
            }
            return { links, totals, invalidBounds }
          })
          const readyRing = computed("message queue ready ring", () => {
            const first = serviceHead.get()
            return coversRing(
              bookState.get().links,
              first === undefined ? undefined : bookKey(first),
            )
          })
          return computed("message queue integrity", () => {
            const { totals, invalidBounds } = bookState.get()
            const unmatchedOrigins = new Set(pageTotals.keys())
            let mismatchedMessageTotals = 0
            for (const [origin, recorded] of totals) {
              unmatchedOrigins.delete(origin)
              if (recorded !== (pageTotals.get(origin)[0] ?? 0n))
                mismatchedMessageTotals++
            }
            return expect({
              validReadyRing: readyRing.get(),
              invalidBookBounds: invalidBounds,
              mismatchedMessageTotals:
                mismatchedMessageTotals + unmatchedOrigins.size,
            }).toEqual({
              validReadyRing: true,
              invalidBookBounds: 0,
              mismatchedMessageTotals: 0,
            })
          })
        },
      }
    },
  )
}

export const parachainMessageQueue = messageQueue(
  polkadotParachains,
  assetHubStorage.entries.MessageQueue,
)
export const relayMessageQueue = messageQueue(
  [relayGenesis],
  (await storageFor(relay)).entries.MessageQueue,
)
