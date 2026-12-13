import {
  createClient,
  type FollowEventWithoutRuntime,
  type FollowResponse,
  type JsonRpcProvider,
  type SubstrateClient,
} from "@polkadot-api/substrate-client"
import { getWsProvider, WsEvent } from "@polkadot-api/ws-provider"
import { eventDecoder } from "./events.ts"
import { RuntimeReader, readRpcHeader } from "./read-runtime.ts"
import {
  abortable,
  bytes,
  checkSignal,
  decodeBlockHeader,
  fromHex,
  hash,
  rpcFailure,
} from "./rpc.ts"
import {
  type BestHeadEvent,
  type BlockRef,
  type BlockWrites,
  ChainError,
  type HeadEvent,
  type HeadSource,
  type Hex,
  type PinnedBlock,
  type PinnedHead,
  type RuntimeDescriptor,
  type StateSource,
  type WatchPlan,
} from "./source.ts"
import { StorageFeed } from "./storage-feed.ts"
import { StorageReader } from "./storage-source.ts"

const emptyWatch: WatchPlan = { keys: [], mainTriePrefixes: [] }
const storageSubscriptionNamespace = crypto.randomUUID()

function storageSubscriptionKey(id: unknown) {
  // PAPI ignores falsy IDs. Encode storage IDs in a separate namespace from chain-head IDs.
  if (typeof id === "string" || typeof id === "number")
    return `${storageSubscriptionNamespace}:${JSON.stringify(id)}`
}

type Pin = {
  kept: boolean
  readers: number
  parent?: Hex
  header?: Promise<BlockRef>
}

type HeadSourceOptions = {
  expectedGenesisHash: Hex
  requestTimeoutMs?: number
  startupTimeoutMs?: number
  maxPinnedBlocks?: number
} & ({ endpoint: string } | { provider: JsonRpcProvider })

export type ChainSourceOptions = HeadSourceOptions & {
  probeWatch?: (block: PinnedBlock) => WatchPlan | Promise<WatchPlan>
  maxBufferedBlocks?: number
  maxBufferedBytes?: number
  fetchConcurrency?: number
  pageSize?: number
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError("Invalid chain source limit")
  return value
}

export function openHeadSource(
  options: HeadSourceOptions,
  signal: AbortSignal,
): Promise<HeadSource> {
  return openSource(options, signal, "heads")
}

export function openStateSource(
  options: ChainSourceOptions,
  signal: AbortSignal,
): Promise<StateSource> {
  return openSource(options, signal, "storage")
}

async function openSource(
  options: ChainSourceOptions,
  signal: AbortSignal,
  mode: "heads" | "storage",
) {
  const limits = {
    request: positive(options.requestTimeoutMs, 10_000),
    startup: positive(options.startupTimeoutMs, 30_000),
    pins: positive(options.maxPinnedBlocks, 128),
    blocks: positive(options.maxBufferedBlocks, 128),
    bytes: positive(options.maxBufferedBytes, 32 * 1024 * 1024),
    fetchConcurrency: positive(options.fetchConcurrency, 1),
    page: Math.min(positive(options.pageSize, 256), 1_000),
  }
  const expectedGenesisHash = hash(options.expectedGenesisHash)
  const connection = new AbortController()
  const startup = AbortSignal.any([
    signal,
    connection.signal,
    AbortSignal.timeout(limits.startup),
  ])
  checkSignal(startup)
  let source: ChainSource | undefined
  const provider =
    "provider" in options
      ? options.provider
      : getWsProvider(options.endpoint, {
          onStatusChanged(status) {
            if (
              status.type === WsEvent.ERROR ||
              status.type === WsEvent.CLOSE
            ) {
              const reason = new ChainError(
                "session-lost",
                "The chain RPC connection was interrupted",
              )
              connection.abort(reason)
              source?.close(reason)
            }
          },
        })
  const client = createClient((receive) => {
    if (mode === "heads") return provider(receive)
    return provider((message) => {
      if (!("method" in message) || message.method !== "state_storage")
        return receive(message)
      const subscription = storageSubscriptionKey(message.params?.subscription)
      if (subscription === undefined) return receive(message)
      receive({ ...message, params: { ...message.params, subscription } })
    })
  })
  try {
    const genesis = hash(
      await client.request("chainSpec_v1_genesisHash", [], startup),
    )
    checkSignal(startup)
    if (genesis !== expectedGenesisHash)
      throw new ChainError("genesis-mismatch", "Unexpected chain genesis hash")
    source = new ChainSource(client, genesis, limits, mode)
    await source.start(options.probeWatch, startup)
    return source
  } catch (error) {
    try {
      throw rpcFailure(error, startup)
    } finally {
      if (source) source.close()
      else client.destroy()
    }
  }
}

class ChainSource {
  readonly #session = new AbortController()
  readonly #pins = new Map<Hex, Pin>()
  readonly #headListeners = new Set<(event: HeadEvent) => void>()
  readonly #writeListeners = new Set<() => void>()
  readonly #runtimes: RuntimeReader
  #events?: { metadata: Hex; decoder: ReturnType<typeof eventDecoder> }
  readonly #feed?: StorageFeed
  #stopFeed?: () => void
  #follow?: FollowResponse
  #reader?: StorageReader
  #headTail = Promise.resolve()
  #pendingHeads = 0
  #bestHash?: Hex
  #finalizedHash?: Hex
  #best?: BestHeadEvent
  #finalized?: BlockRef

  constructor(
    private readonly client: SubstrateClient,
    readonly genesisHash: Hex,
    private readonly limits: {
      request: number
      pins: number
      blocks: number
      bytes: number
      fetchConcurrency: number
      page: number
    },
    mode: "heads" | "storage",
  ) {
    this.#runtimes = new RuntimeReader(client, limits.request)
    if (mode === "storage")
      this.#feed = new StorageFeed(limits.blocks, limits.bytes, (gap) => {
        if (gap) this.#publish({ kind: "storage-gap" })
        for (const notify of this.#writeListeners) notify()
      })
  }

  async start(
    probeWatch: ChainSourceOptions["probeWatch"],
    signal: AbortSignal,
  ): Promise<void> {
    if (this.#feed) await this.#subscribeStorage(this.#feed, signal)
    const follow = this.client.chainHead(
      false,
      (event) => this.#onFollow(event),
      (error) => {
        if (this.#session.signal.aborted) return
        const failure = rpcFailure(error, this.#session.signal)
        this.close(
          failure.kind === "unsupported"
            ? failure
            : new ChainError("session-lost", "The chain-head session stopped", {
                cause: error,
              }),
        )
      },
    )
    this.#follow = follow
    const reader =
      this.#feed &&
      new StorageReader(
        this.client,
        this.limits.page,
        this.limits.request,
        this.limits.fetchConcurrency,
        follow,
      )
    this.#reader = reader
    const combined = AbortSignal.any([signal, this.#session.signal])
    while (!this.#best || !this.#finalized) {
      await waitForChange(this.#headListeners, combined)
    }
    const target = this.#best.block
    const verifyHeader = async (pinned: PinnedHead) => {
      const historical = await readRpcHeader(
        this.client,
        target.hash,
        this.#deadline(pinned.signal),
      )
      if (
        historical.parentHash !== target.parentHash ||
        historical.number !== target.number ||
        historical.stateRoot !== target.stateRoot
      ) {
        throw new ChainError(
          "incomplete",
          "Header methods disagree about the selected block",
        )
      }
    }
    if (!reader) return this.withHead(target.hash, combined, verifyHeader)
    await this.withBlock(target.hash, combined, async (pinned) => {
      await verifyHeader(pinned)
      const watch = (await probeWatch?.(pinned)) ?? emptyWatch
      await reader.probe(target.hash, watch, pinned.signal)
      await pinned.runtime()
    })
  }

  getBestHead(): BlockRef {
    return this.getBestObservation().block
  }

  getBestObservation(): BestHeadEvent {
    checkSignal(this.#session.signal)
    if (!this.#best)
      throw new ChainError("unavailable", "Best head has not initialized")
    return this.#best
  }

  getFinalizedHead(): BlockRef {
    checkSignal(this.#session.signal)
    if (!this.#finalized)
      throw new ChainError("unavailable", "Finalized head has not initialized")
    return this.#finalized
  }

  async *heads(signal: AbortSignal): AsyncGenerator<HeadEvent> {
    const combined = AbortSignal.any([signal, this.#session.signal])
    let pending: HeadEvent[] | null = [
      { kind: "finalized", block: this.getFinalizedHead() },
      this.getBestObservation(),
    ]
    const push = (event: HeadEvent) => {
      if (pending && pending.length < this.limits.pins) pending.push(event)
      else pending = null
    }
    this.#headListeners.add(push)
    try {
      for (;;) {
        checkSignal(combined)
        // After a gap, sample the current heads when the reader catches up.
        if (pending === null) {
          pending = []
          yield {
            kind: "head-gap",
            best: this.getBestObservation(),
            finalized: this.getFinalizedHead(),
          }
          continue
        }
        const event = pending.shift()
        if (!event) {
          await waitForChange(this.#headListeners, combined)
          continue
        }
        if (event.kind === "best" && !this.#pins.has(event.block.hash)) {
          pending = null
          continue
        }
        yield event
      }
    } finally {
      this.#headListeners.delete(push)
    }
  }

  async headerAt(blockHash: Hex, signal: AbortSignal): Promise<BlockRef> {
    const target = hash(blockHash)
    const combined = this.#deadline(signal)
    const pin = this.#pins.get(target)
    if (!pin) return readRpcHeader(this.client, target, combined)
    const release = this.#hold(target)
    try {
      return await this.#pinnedHeader(target, pin, combined)
    } finally {
      release()
    }
  }

  async writesAt(
    blockHash: Hex,
    watch: WatchPlan,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<BlockWrites> {
    const target = hash(blockHash)
    if (!Number.isSafeInteger(waitMs) || waitMs < 0)
      throw new RangeError("Invalid storage wait time")
    const combined = AbortSignal.any([signal, this.#session.signal])
    const deadline = AbortSignal.timeout(waitMs)
    const wait = AbortSignal.any([combined, deadline])
    for (;;) {
      checkSignal(combined)
      const batch = this.#feed?.get(target, watch)
      if (batch) return batch
      if (waitMs === 0 || deadline.aborted) break
      try {
        await waitForChange(this.#writeListeners, wait)
      } catch (error) {
        checkSignal(combined)
        if (!deadline.aborted) throw error
      }
    }
    return {
      blockHash: target,
      covered: emptyWatch,
      changes: [],
    }
  }

  retainBlock(target: Hex) {
    checkSignal(this.#session.signal)
    return this.#hold(target)
  }

  async finalizedHashAt(
    height: number,
    boundary: BlockRef,
    caller: AbortSignal,
  ) {
    if (!Number.isSafeInteger(height) || height < 0 || height > boundary.number)
      throw new RangeError("Block height is outside the finalized range")
    const signal = this.#deadline(
      AbortSignal.any([caller, this.#session.signal]),
    )
    checkSignal(signal)
    if (height === boundary.number) return boundary.hash
    try {
      const raw = await this.client.request<unknown>(
        "chain_getBlockHash",
        [height],
        signal,
      )
      if (raw === null)
        throw new ChainError(
          "unavailable",
          "Finalized block hash is unavailable",
        )
      return hash(raw)
    } catch (error) {
      throw rpcFailure(error, signal)
    }
  }

  async nativeTransfers(block: BlockRef, caller: AbortSignal) {
    const signal = this.#deadline(
      AbortSignal.any([caller, this.#session.signal]),
    )
    const runtime = await this.#executionRuntime(block, signal)
    if (!runtime)
      throw new ChainError("unsupported", "Genesis has no execution runtime")
    if (this.#events?.metadata !== runtime.metadataHash) {
      this.#events = {
        metadata: runtime.metadataHash,
        decoder: eventDecoder(runtime.metadata),
      }
    }
    const decoder = this.#events.decoder
    const watch = {
      keys: [{ key: decoder.key, childTrie: null }],
      mainTriePrefixes: [],
    }
    const writes = this.#feed?.get(block.hash, watch)
    const change = writes?.changes.find(({ key }) => key === decoder.key)
    if (change) return decoder.nativeTransfers(change.value)

    if (this.#pins.has(block.hash)) {
      return this.withBlock(block.hash, signal, async (pin) => {
        let value: Uint8Array | null | undefined
        for await (const page of pin.snapshot(watch)) {
          if (page.kind === "rows") {
            for (const row of page.rows) value = row.value
          } else if (page.blockHash === block.hash && value !== undefined) {
            return decoder.nativeTransfers(value)
          }
        }
        throw new ChainError(
          "incomplete",
          "System.Events storage read did not complete",
        )
      })
    }

    try {
      const raw = await this.client.request<unknown>(
        "state_getStorage",
        [decoder.key, block.hash],
        signal,
      )
      // A null result needs an independent state-availability check on this block.
      if (raw === null) await this.#runtimes.read(block.hash, signal)
      checkSignal(signal)
      return decoder.nativeTransfers(raw === null ? null : fromHex(bytes(raw)))
    } catch (error) {
      throw rpcFailure(error, signal)
    }
  }

  withBlock<T>(
    blockHash: Hex,
    signal: AbortSignal,
    work: (block: PinnedBlock) => Promise<T>,
  ): Promise<T> {
    return this.withHead(blockHash, signal, ({ block, signal }) => {
      const reader = this.#reader
      if (!reader)
        throw new ChainError("unavailable", "Pinned storage is unavailable")
      return work({
        block,
        signal,
        snapshot: (watch) => reader.snapshot(block.hash, watch, signal),
        runtime: () => this.#runtimes.read(block.hash, signal),
        executionRuntime: () => this.#executionRuntime(block, signal),
      })
    })
  }

  async withHead<T>(
    blockHash: Hex,
    signal: AbortSignal,
    work: (head: PinnedHead) => Promise<T>,
  ): Promise<T> {
    const target = hash(blockHash)
    const pin = this.#pins.get(target)
    const scope = new AbortController()
    const combined = AbortSignal.any([
      signal,
      this.#session.signal,
      scope.signal,
    ])
    checkSignal(combined)
    if (!pin)
      throw new ChainError(
        "unavailable",
        "The requested block has no active pin",
      )
    const release = this.#hold(target)
    try {
      const block = await this.#pinnedHeader(
        target,
        pin,
        this.#deadline(combined),
      )
      checkSignal(combined)
      const result = await abortable(
        work({ block, signal: combined }),
        combined,
      )
      checkSignal(combined)
      return result
    } finally {
      scope.abort()
      release()
    }
  }

  close(
    reason = new ChainError("session-lost", "The chain source closed"),
  ): void {
    if (this.#session.signal.aborted) return
    this.#session.abort(reason)
    this.#headListeners.clear()
    this.#writeListeners.clear()
    this.#feed?.clear()
    this.#pins.clear()
    this.#stopFeed?.()
    this.#follow?.unfollow()
    this.client.destroy()
  }

  #deadline(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([
      signal,
      this.#session.signal,
      AbortSignal.timeout(this.limits.request),
    ])
  }

  #subscribeStorage(feed: StorageFeed, signal: AbortSignal): Promise<void> {
    const subscribed = new Promise<void>((resolve, reject) => {
      this.client._request<unknown, unknown>("state_subscribeStorage", [], {
        onSuccess: (id, subscribe) => {
          const key = storageSubscriptionKey(id)
          if (key === undefined) {
            reject(
              new ChainError(
                "unsupported",
                "Failed to subscribe to wildcard storage changes",
              ),
            )
            return
          }
          const unsubscribe = subscribe(key, {
            next: (event) => {
              if (!this.#session.signal.aborted) feed.accept(event)
            },
            error: (cause) => {
              this.close(
                new ChainError(
                  "session-lost",
                  "The wildcard storage subscription stopped",
                  { cause },
                ),
              )
            },
          })
          this.#stopFeed = () => {
            unsubscribe()
            this.client._request("state_unsubscribeStorage", [id])
          }
          resolve()
        },
        onError: reject,
      })
    })
    return abortable(subscribed, signal)
  }

  #onFollow(event: FollowEventWithoutRuntime): void {
    if (this.#session.signal.aborted) return
    try {
      switch (event.type) {
        case "initialized": {
          const hashes = event.finalizedBlockHashes.map(hash)
          const finalized = hashes.pop()
          if (!finalized || this.#finalizedHash)
            throw new ChainError("incomplete", "Invalid follow initialization")
          this.#pins.set(finalized, { kept: true, readers: 0 })
          for (const previous of hashes) this.#feed?.retire(previous)
          this.#unpin(hashes)
          this.#finalizedHash = finalized
          this.#queueHead("finalized", finalized)
          break
        }
        case "newBlock": {
          const block = hash(event.blockHash)
          const parent = hash(event.parentBlockHash)
          if (!this.#pins.has(block))
            this.#pins.set(block, { kept: true, readers: 0, parent })
          if (this.#pins.size > this.limits.pins) {
            throw new ChainError(
              "session-lost",
              "The follow pin limit was exceeded",
            )
          }
          break
        }
        case "bestBlockChanged": {
          const block = hash(event.bestBlockHash)
          if (block === this.#bestHash) break
          this.#bestHash = block
          this.#queueHead("best", block)
          break
        }
        case "finalized": {
          const finalized = event.finalizedBlockHashes.map(hash)
          const next = finalized.pop()
          const previous = this.#finalizedHash
          if (next && next !== previous) {
            this.#finalizedHash = next
            this.#queueHead("finalized", next)
            if (previous) this.#retire(previous)
          }
          for (const block of finalized) this.#retire(block)
          for (const pruned of event.prunedBlockHashes)
            this.#retire(hash(pruned))
          break
        }
      }
    } catch (error) {
      this.close(
        new ChainError("session-lost", "Inconsistent chain-head notification", {
          cause: error,
        }),
      )
    }
  }

  #queueHead(kind: "best" | "finalized", target: Hex): void {
    const pin = this.#pins.get(target)
    if (!pin)
      throw new ChainError(
        "session-lost",
        "The node selected a block outside its follow window",
      )
    if (this.#pendingHeads >= this.limits.pins) {
      throw new ChainError(
        "session-lost",
        "Too many unresolved head notifications",
      )
    }
    const observedAt = Date.now()
    this.#pendingHeads += 1
    const release = this.#hold(target)
    const ready = this.#pinnedHeader(
      target,
      pin,
      this.#deadline(this.#session.signal),
    )
    // Attach immediately so a later header can fail while an earlier head is pending.
    void ready.catch(() => undefined)
    this.#headTail = this.#headTail
      .then(async () => {
        try {
          const block = await ready
          checkSignal(this.#session.signal)
          const previous = kind === "best" ? this.#best?.block : this.#finalized
          const event: HeadEvent =
            kind === "best" ? { kind, block, observedAt } : { kind, block }
          if (event.kind === "best") this.#best = event
          else this.#finalized = block
          if (previous) {
            const previousPin = this.#pins.get(previous.hash)
            if (previousPin) this.#release(previous.hash, previousPin)
          }
          this.#publish(event)
        } finally {
          this.#pendingHeads -= 1
          release()
        }
      })
      .catch((error) => {
        const reason =
          error instanceof ChainError && error.kind === "deadline"
            ? "deadline"
            : "session-lost"
        this.close(
          new ChainError(reason, "Could not resolve a chain head", {
            cause: error,
          }),
        )
      })
  }

  #publish(event: HeadEvent): void {
    for (const listener of this.#headListeners) listener(event)
  }

  #hold(block: Hex): () => void {
    const pin = this.#pins.get(block)
    if (!pin)
      throw new ChainError(
        "unavailable",
        "The requested block is no longer pinned",
      )
    pin.readers += 1
    return () => {
      pin.readers -= 1
      this.#release(block, pin)
    }
  }

  #retire(block: Hex): void {
    const pin = this.#pins.get(block)
    if (!pin) return
    pin.kept = false
    this.#release(block, pin)
  }

  #release(block: Hex, pin: Pin): void {
    if (pin.kept || pin.readers > 0 || this.#session.signal.aborted) return
    // The last published heads stay readable while replacement headers resolve.
    if (this.#best?.block.hash === block || this.#finalized?.hash === block)
      return
    this.#feed?.retire(block)
    this.#pins.delete(block)
    this.#unpin([block])
  }

  #unpin(hashes: Hex[]): void {
    if (hashes.length === 0) return
    void this.#follow?.unpin(hashes).catch((cause) => {
      this.close(
        new ChainError("session-lost", "Failed to release chain-head pins", {
          cause,
        }),
      )
    })
  }

  async #pinnedHeader(
    target: Hex,
    pin: Pin,
    signal: AbortSignal,
  ): Promise<BlockRef> {
    checkSignal(signal)
    try {
      const follow = this.#follow
      if (!follow) throw new ChainError("unavailable", "Follow is unavailable")
      pin.header ??= follow
        .header(target)
        .then((raw) => {
          if (raw == null)
            throw new ChainError(
              "unavailable",
              "Node returned no pinned header",
            )
          const block = decodeBlockHeader(target, fromHex(bytes(raw)))
          if (pin.parent && pin.parent !== block.parentHash) {
            throw new ChainError(
              "incomplete",
              "Pinned header disagrees with follow ancestry",
            )
          }
          return block
        })
        .catch((error) => {
          pin.header = undefined
          throw error
        })
      return await abortable(pin.header, signal)
    } catch (error) {
      throw rpcFailure(error, signal)
    }
  }

  async #executionRuntime(
    block: BlockRef,
    signal: AbortSignal,
  ): Promise<RuntimeDescriptor | null> {
    checkSignal(signal)
    if (block.number === 0) return null
    const parent = block.parentHash
    const release = this.#pins.has(parent) ? this.#hold(parent) : undefined
    try {
      return await this.#runtimes.read(parent, signal)
    } finally {
      release?.()
    }
  }
}

function waitForChange<T extends unknown[]>(
  listeners: Set<(...args: T) => void>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      listeners.delete(notify)
      signal.removeEventListener("abort", abort)
    }
    const notify = () => {
      cleanup()
      resolve()
    }
    const abort = () => {
      cleanup()
      try {
        checkSignal(signal)
      } catch (error) {
        reject(error)
      }
    }
    listeners.add(notify)
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
  })
}
