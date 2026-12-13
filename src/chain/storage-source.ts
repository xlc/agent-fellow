import { setTimeout } from "node:timers/promises"
import { Storage } from "@polkadot-api/substrate-bindings"
import {
  type FollowResponse,
  OperationLimitError,
  RpcError,
  type SubstrateClient,
} from "@polkadot-api/substrate-client"
import { z } from "zod"
import { childStorageKey } from "./child-storage.ts"
import {
  abortable,
  bytes,
  checkSignal,
  fromHex,
  hash,
  rpcFailure,
} from "./rpc.ts"
import {
  ChainError,
  type Hex,
  type SnapshotEvent,
  type StorageAddress,
  type StorageChange,
  type WatchPlan,
} from "./source.ts"

const probeMainKey = bytes(Storage("System")("Number").enc())
const oversizedResponse = -32008
const pageValues = z
  .array(
    z.object({
      block: z.string(),
      changes: z.array(z.tuple([z.string(), z.string().nullable()])),
    }),
  )
  .length(1)

export async function mainStorageValues(
  client: SubstrateClient,
  block: Hex,
  keys: Hex[],
  signal: AbortSignal,
): Promise<(string | null)[]> {
  const request = await client.request<unknown>(
    "state_queryStorageAt",
    [keys, block],
    signal,
  )
  // Some nodes omit the empty change set. No values are needed for an empty page.
  if (keys.length === 0 && Array.isArray(request) && request.length === 0)
    return []
  const [page] = pageValues.parse(request)
  if (
    !page ||
    hash(page.block) !== block ||
    page.changes.length !== keys.length
  ) {
    throw new ChainError(
      "incomplete",
      "Storage value page did not match the requested block and keys",
    )
  }
  const values = new Map(
    page.changes.map(([key, value]) => [bytes(key), value]),
  )
  return keys.map((key) => {
    const value = values.get(key)
    if (value === undefined)
      throw new ChainError(
        "incomplete",
        "Storage response omitted a requested key",
      )
    return value
  })
}

type Trie = { exact: Set<Hex>; prefixes: Set<Hex> }

export function mergeWatches(watches: Iterable<WatchPlan>): WatchPlan {
  return describeWatch(groupWatches(watches))
}

function describeWatch(tries: Map<Hex | null, Trie>): WatchPlan {
  const keys: StorageAddress[] = []
  const childTriePrefixes: { childTrie: Hex; prefix: Hex }[] = []
  for (const [childTrie, { exact, prefixes }] of tries) {
    for (const key of exact) keys.push({ childTrie, key })
    if (childTrie !== null) {
      for (const prefix of prefixes)
        childTriePrefixes.push({ childTrie, prefix })
    }
  }
  return {
    keys,
    mainTriePrefixes: [...(tries.get(null)?.prefixes ?? [])],
    childTriePrefixes,
  }
}

function groupWatches(watches: Iterable<WatchPlan>): Map<Hex | null, Trie> {
  const tries = new Map<Hex | null, Trie>()
  const trie = (child: Hex | null) => {
    const childTrie = child === null ? null : bytes(child)
    let group = tries.get(childTrie)
    if (!group) {
      group = { exact: new Set(), prefixes: new Set() }
      tries.set(childTrie, group)
    }
    return group
  }

  for (const watch of watches) {
    for (const { childTrie, key } of watch.keys)
      trie(childTrie).exact.add(bytes(key))
    for (const prefix of watch.mainTriePrefixes)
      trie(null).prefixes.add(bytes(prefix))
    for (const { childTrie, prefix } of watch.childTriePrefixes ?? [])
      trie(childTrie).prefixes.add(bytes(prefix))
  }
  return tries
}

function disjointPrefixes(prefixes: Set<Hex>): Hex[] {
  const result: Hex[] = []
  for (const prefix of [...prefixes].sort()) {
    const previous = result.at(-1)
    if (previous === undefined || !prefix.startsWith(previous))
      result.push(prefix)
  }
  return result
}

export class StorageReader {
  #previous = Promise.resolve()

  constructor(
    private readonly client: SubstrateClient,
    private readonly pageSize: number,
    private readonly requestTimeoutMs: number,
    private readonly fetchConcurrency: number,
    private readonly follow?: FollowResponse,
  ) {}

  async readMainValue(block: Hex, key: Hex, signal: AbortSignal) {
    const [row] = await this.#readValues(block, null, [key], signal)
    if (!row)
      throw new ChainError("incomplete", "Storage response omitted a key")
    return row.value
  }

  async *snapshot(
    blockHash: Hex,
    watch: WatchPlan,
    signal: AbortSignal,
  ): AsyncGenerator<SnapshotEvent> {
    const tries = groupWatches([watch])
    for (const [childTrie, { exact, prefixes }] of tries) {
      const ranges = disjointPrefixes(prefixes)
      const coveredExact = new Set<Hex>()
      const uncoveredExact: Hex[] = []
      for (const key of exact) {
        if (ranges.some((prefix) => key.startsWith(prefix)))
          coveredExact.add(key)
        else uncoveredExact.push(key)
      }

      for await (const rows of this.#values(
        blockHash,
        childTrie,
        uncoveredExact,
        signal,
      )) {
        yield { kind: "rows", rows }
      }

      for (const prefix of ranges) {
        for await (const rows of this.#prefixRows(
          blockHash,
          childTrie,
          prefix,
          signal,
        )) {
          for (const row of rows) coveredExact.delete(row.key)
          yield { kind: "rows", rows }
        }
      }

      const missing = [...coveredExact]
      for (let offset = 0; offset < missing.length; offset += this.pageSize) {
        checkSignal(signal)
        const rows = missing
          .slice(offset, offset + this.pageSize)
          .map((key) => ({ childTrie, key, value: null }))
        yield { kind: "rows", rows }
      }
    }
    checkSignal(signal)
    yield { kind: "complete", blockHash, covered: describeWatch(tries) }
  }

  async probe(
    blockHash: Hex,
    watch: WatchPlan,
    signal: AbortSignal,
  ): Promise<void> {
    const tries = groupWatches([watch])
    if (!tries.has(null))
      tries.set(null, { exact: new Set(), prefixes: new Set() })
    for (const [childTrie, { exact, prefixes }] of tries) {
      const prefix = prefixes.values().next().value
      const key = exact.values().next().value ?? prefix ?? probeMainKey
      const page = await this.#page(
        blockHash,
        childTrie,
        prefix ?? key,
        null,
        1,
        signal,
      )
      if (prefix !== undefined)
        await this.#pageValues(blockHash, childTrie, page, signal)
      const probeKey = page[0] ?? key
      for await (const rows of this.#values(
        blockHash,
        childTrie,
        [probeKey],
        signal,
      )) {
        if (page.length > 0 && rows[0]?.value == null) {
          throw new ChainError(
            "incomplete",
            "A storage capability probe found inconsistent pinned state",
          )
        }
      }
    }
  }

  async *#prefixRows(
    block: Hex,
    trie: Hex | null,
    prefix: Hex,
    signal: AbortSignal,
  ) {
    let cursor: Hex | null = null
    const stop = new AbortController()
    const bounded = AbortSignal.any([signal, stop.signal])
    try {
      for (;;) {
        const pages: Hex[][] = []
        while (pages.length < this.fetchConcurrency) {
          const keys: Hex[] = await this.#page(
            block,
            trie,
            prefix,
            cursor,
            this.pageSize,
            bounded,
          )
          const last = keys.at(-1)
          if (last === undefined) break
          pages.push(keys)
          cursor = last
        }
        // Key cursors are sequential. The values for these pages are independent at this hash.
        const batches = await Promise.all(
          pages.map((keys) => this.#pageValues(block, trie, keys, bounded)),
        )
        for (const rows of batches) {
          checkSignal(bounded)
          yield rows
        }
        if (pages.length < this.fetchConcurrency) return
      }
    } finally {
      stop.abort()
    }
  }

  async #page(
    blockHash: Hex,
    childTrie: Hex | null,
    prefix: Hex,
    cursor: Hex | null,
    size: number,
    signal: AbortSignal,
  ): Promise<Hex[]> {
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.requestTimeoutMs),
    ])
    const method =
      childTrie === null ? "state_getKeysPaged" : "childstate_getKeysPaged"
    const pageParams = [prefix, size, cursor, blockHash]
    const params =
      childTrie === null
        ? pageParams
        : [childStorageKey(childTrie), ...pageParams]
    try {
      checkSignal(deadline)
      const response = await this.client.request<unknown>(
        method,
        params,
        deadline,
      )
      checkSignal(deadline)
      if (!Array.isArray(response) || response.length > size) {
        throw new ChainError("incomplete", "Invalid storage key page")
      }
      const keys = response.map(bytes)
      let previous = cursor
      for (const key of keys) {
        if (!key.startsWith(prefix) || (previous !== null && key <= previous)) {
          throw new ChainError(
            "incomplete",
            "Storage key page left its range or failed to advance",
          )
        }
        previous = key
      }
      return keys
    } catch (error) {
      throw rpcFailure(error, deadline)
    }
  }

  async #pageValues(
    block: Hex,
    childTrie: Hex | null,
    keys: Hex[],
    signal: AbortSignal,
  ) {
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.requestTimeoutMs),
    ])
    const rows = await this.#rpcValues(block, childTrie, keys, deadline)
    if (rows.some(({ value }) => value === null))
      throw new ChainError(
        "incomplete",
        "Pinned state omitted a listed storage value",
      )
    return rows
  }

  async #rpcValues(
    block: Hex,
    childTrie: Hex | null,
    keys: Hex[],
    deadline: AbortSignal,
  ): Promise<StorageChange[]> {
    try {
      checkSignal(deadline)
      const values =
        childTrie === null
          ? await mainStorageValues(this.client, block, keys, deadline)
          : await this.client.request<unknown>(
              "childstate_getStorageEntries",
              [childStorageKey(childTrie), keys, block],
              deadline,
            )
      checkSignal(deadline)
      if (!Array.isArray(values) || values.length !== keys.length) {
        throw new ChainError("incomplete", "Invalid storage value page")
      }
      return keys.map((key, index) => {
        const raw = values[index]
        return {
          key,
          childTrie,
          value: raw === null ? null : fromHex(bytes(raw)),
        }
      })
    } catch (error) {
      if (
        !(error instanceof RpcError) ||
        error.code !== oversizedResponse ||
        keys.length < 2
      )
        throw rpcFailure(error, deadline)

      const middle = Math.floor(keys.length / 2)
      const first = await this.#rpcValues(
        block,
        childTrie,
        keys.slice(0, middle),
        deadline,
      )
      const second = await this.#rpcValues(
        block,
        childTrie,
        keys.slice(middle),
        deadline,
      )
      return first.concat(second)
    }
  }

  async *#values(
    blockHash: Hex,
    childTrie: Hex | null,
    keys: Hex[],
    signal: AbortSignal,
  ) {
    // Each item counts as an operation against the follow budget.
    for (let offset = 0; offset < keys.length; offset += 16) {
      yield await this.#readValues(
        blockHash,
        childTrie,
        keys.slice(offset, offset + 16),
        signal,
      )
    }
  }

  #readValues(
    block: Hex,
    childTrie: Hex | null,
    keys: Hex[],
    signal: AbortSignal,
  ) {
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.requestTimeoutMs),
    ])
    // Snapshots and exact reads share the same operation budget.
    const result = this.#previous.then(() =>
      this.#readBatch(block, childTrie, keys, deadline),
    )
    this.#previous = result.then(
      () => undefined,
      () => undefined,
    )
    return abortable(result, deadline)
  }

  async #readBatch(
    blockHash: Hex,
    childTrie: Hex | null,
    keys: Hex[],
    signal: AbortSignal,
  ): Promise<StorageChange[]> {
    const follow = this.follow
    if (!follow) return this.#rpcValues(blockHash, childTrie, keys, signal)
    const values = new Map<Hex, Hex>()
    let pending = keys
    try {
      while (pending.length > 0) {
        checkSignal(signal)
        try {
          const discarded = await this.#operation(
            follow,
            blockHash,
            childTrie,
            pending,
            values,
            signal,
          )
          checkSignal(signal)
          pending = pending.slice(pending.length - discarded)
        } catch (error) {
          if (!(error instanceof OperationLimitError)) throw error
          await setTimeout(20, undefined, { signal })
        }
      }
    } catch (error) {
      throw rpcFailure(error, signal)
    }
    return keys.map((key) => {
      const value = values.get(key)
      return {
        key,
        childTrie,
        value: value === undefined ? null : fromHex(value),
      }
    })
  }

  #operation(
    follow: FollowResponse,
    blockHash: Hex,
    childTrie: Hex | null,
    pending: Hex[],
    values: Map<Hex, Hex>,
    signal: AbortSignal,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      let discarded = 0
      let accepted = new Set(pending)
      let cancel: (() => void) | undefined
      const fail = (error: unknown) => {
        signal.removeEventListener("abort", abort)
        cancel?.()
        reject(error)
      }
      const abort = () => {
        try {
          checkSignal(signal)
        } catch (error) {
          fail(error)
        }
      }
      signal.addEventListener("abort", abort, { once: true })
      try {
        cancel = follow.storageSubscription(
          blockHash,
          pending.map((key) => ({ key, type: "value" })),
          childTrie,
          (items) => {
            try {
              for (const item of items) {
                const key = bytes(item.key)
                const value = bytes(item.value)
                if (
                  !accepted.has(key) ||
                  (values.has(key) && values.get(key) !== value)
                ) {
                  throw new ChainError(
                    "incomplete",
                    "Unexpected or conflicting storage result",
                  )
                }
                values.set(key, value)
              }
            } catch (error) {
              fail(error)
            }
          },
          fail,
          () => {
            signal.removeEventListener("abort", abort)
            resolve(discarded)
          },
          (count) => {
            if (
              !Number.isInteger(count) ||
              count < 0 ||
              count >= pending.length
            ) {
              fail(
                new ChainError("incomplete", "Invalid discarded storage count"),
              )
              return
            }
            discarded = count
            if (count > 0) accepted = new Set(pending.slice(0, -count))
          },
        )
        if (signal.aborted) abort()
      } catch (error) {
        fail(error)
      }
    })
  }
}
