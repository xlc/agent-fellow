import { z } from "zod"
import { CHILD_STORAGE_PREFIX } from "./child-storage.ts"
import { bytes, fromHex, hash } from "./rpc.ts"
import type { BlockWrites, Hex, WatchPlan } from "./source.ts"
import { normalizeWatch } from "./storage-source.ts"

const notification = z.object({
  block: z.string(),
  changes: z.unknown(),
})
const storageChanges = z.array(z.tuple([z.string(), z.string().nullable()]))

type BufferedWrites = { changes: Map<Hex, Hex | null>; size: number }

export class StorageFeed {
  readonly #blocks = new Map<Hex, BufferedWrites | null>()
  readonly #retired = new Set<Hex>()
  #size = 0

  constructor(
    private readonly maxBlocks: number,
    private readonly maxBytes: number,
    private readonly changed: (gap: boolean) => void,
  ) {}

  accept(payload: unknown): void {
    let blockHash: Hex | undefined
    let batch: BufferedWrites | null
    try {
      const raw = notification.parse(payload)
      blockHash = hash(raw.block)
      if (this.#retired.has(blockHash)) return
      const prior = this.#blocks.get(blockHash)
      if (prior === null) return
      const changes = new Map<Hex, Hex | null>()
      let size = 0
      for (const [rawKey, rawValue] of storageChanges.parse(raw.changes)) {
        const key = bytes(rawKey)
        const value = rawValue === null ? null : bytes(rawValue)
        if (changes.has(key) && changes.get(key) !== value) {
          this.#store(blockHash, null)
          return
        }
        size += key.length + (value?.length ?? 0) + 64
        if (size > this.maxBytes) {
          this.#store(blockHash, null)
          return
        }
        changes.set(key, value)
      }
      batch = { changes, size }
      if (prior) {
        if (sameChanges(prior.changes, changes)) return
        batch = null
      }
    } catch {
      if (blockHash) this.#store(blockHash, null)
      else {
        this.clear()
        this.changed(true)
      }
      return
    }
    this.#store(blockHash, batch)
  }

  get(blockHash: Hex, watch: WatchPlan): BlockWrites | undefined {
    const batch = this.#blocks.get(blockHash)
    if (batch === undefined) return undefined
    if (!batch) {
      return {
        blockHash,
        coverage: "partial",
        covered: { keys: [], mainTriePrefixes: [] },
        changes: [],
      }
    }
    const read = normalizeWatch(watch)
    const keys = read.keys.filter(
      ({ childTrie, key }) =>
        childTrie === null && !key.startsWith(CHILD_STORAGE_PREFIX),
    )
    const mainTriePrefixes = read.mainTriePrefixes.filter(
      (prefix) =>
        !prefix.startsWith(CHILD_STORAGE_PREFIX) &&
        !CHILD_STORAGE_PREFIX.startsWith(prefix),
    )
    const exact = new Set(keys.map(({ key }) => key))
    const changes: BlockWrites["changes"] = [...batch.changes].flatMap(
      ([key, value]) =>
        exact.has(key) ||
        mainTriePrefixes.some((prefix) => key.startsWith(prefix))
          ? [
              {
                key,
                childTrie: null,
                value: value === null ? null : fromHex(value),
              },
            ]
          : [],
    )
    const complete =
      keys.length === read.keys.length &&
      mainTriePrefixes.length === read.mainTriePrefixes.length &&
      !read.childTriePrefixes?.length
    return {
      blockHash,
      coverage: complete ? "complete" : "partial",
      covered: { keys, mainTriePrefixes },
      changes,
    }
  }

  retire(blockHash: Hex): void {
    this.#remove(blockHash)
    this.#retired.add(blockHash)
    if (this.#retired.size > this.maxBlocks) {
      const oldest = this.#retired.values().next()
      if (!oldest.done) this.#retired.delete(oldest.value)
    }
  }

  #remove(blockHash: Hex): void {
    this.#size -= this.#blocks.get(blockHash)?.size ?? 0
    this.#blocks.delete(blockHash)
  }

  clear(): void {
    this.#blocks.clear()
    this.#size = 0
  }

  #store(blockHash: Hex, batch: BufferedWrites | null): void {
    this.#remove(blockHash)
    this.#blocks.set(blockHash, batch)
    this.#size += batch?.size ?? 0
    while (this.#blocks.size > this.maxBlocks || this.#size > this.maxBytes) {
      const oldest = this.#blocks.keys().next()
      if (oldest.done) break
      this.#remove(oldest.value)
    }
    // Evicted hashes already fall back to pinned reads when requested.
    this.changed(batch === null)
  }
}

function sameChanges(
  left: Map<Hex, Hex | null>,
  right: Map<Hex, Hex | null>,
): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false
  }
  return true
}
