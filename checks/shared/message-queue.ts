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
          const invalidBounds = bookRows.count(
            "invalid message queue book bounds",
            ({ begin, end, count }) => begin > end || end - begin > count,
          )
          const pageTotals = storage.groupSums(
            "remaining messages in retained pages",
            pages,
            ({ remaining }, [origin]) => [bookKey(origin), [BigInt(remaining)]],
          )
          const bookTotals = storage.groupSums(
            "recorded message counts per queue",
            books,
            ({ message_count }, [origin]) => [bookKey(origin), [message_count]],
          )
          const readyRing = computed("message queue ready ring", () => {
            const links = new Map<Hex, { prev: Hex; next: Hex }>()
            for (const [[origin], { ready_neighbours }] of bookRows.entries()) {
              if (!ready_neighbours) continue
              links.set(bookKey(origin), {
                prev: bookKey(ready_neighbours.prev),
                next: bookKey(ready_neighbours.next),
              })
            }
            const first = serviceHead.get()
            return coversRing(
              links,
              first === undefined ? undefined : bookKey(first),
            )
          })
          return computed("message queue integrity", () => {
            const origins = new Set([
              ...pageTotals.keys(),
              ...bookTotals.keys(),
            ])
            let mismatchedMessageTotals = 0
            for (const origin of origins) {
              const [remaining = 0n] = pageTotals.get(origin)
              const [recorded = 0n] = bookTotals.get(origin)
              if (remaining !== recorded) mismatchedMessageTotals++
            }
            return expect({
              validReadyRing: readyRing.get(),
              invalidBookBounds: invalidBounds.get(),
              mismatchedMessageTotals,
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
