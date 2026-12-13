import {
  Blake2256,
  blockHeader,
  metadata,
} from "@polkadot-api/substrate-bindings"
import type {
  JsonRpcMessage,
  JsonRpcProvider,
  JsonRpcRequest,
} from "@polkadot-api/substrate-client"
import { hash, toHex } from "../../src/chain/rpc.ts"
import type { BlockRef, Hex } from "../../src/chain/source.ts"

const zero: Hex = `0x${"00".repeat(32)}`
const root = (tag: number) =>
  hash(`0x${tag.toString(16).padStart(2, "0").repeat(32)}`)
const childPrefix = "0x3a6368696c645f73746f726167653a64656661756c743a"

function runtimeMetadata(valueTag: "u16" | "u32"): Hex {
  return toHex(
    metadata.enc({
      magicNumber: 0x6174656d,
      metadata: {
        tag: "v14",
        value: {
          lookup: [
            {
              id: 0,
              path: [],
              params: [],
              def: { tag: "primitive", value: { tag: "u8", value: undefined } },
              docs: [],
            },
            {
              id: 1,
              path: [],
              params: [],
              def: {
                tag: "primitive",
                value: { tag: valueTag, value: undefined },
              },
              docs: [],
            },
          ],
          pallets: [
            {
              name: "Fixture",
              docs: [],
              storage: {
                prefix: "ActualPrefix",
                items: [
                  {
                    name: "Items",
                    modifier: 0,
                    type: {
                      tag: "map",
                      value: {
                        key: 0,
                        value: 1,
                        hashers: [{ tag: "Twox64Concat", value: undefined }],
                      },
                    },
                    fallback: "0x",
                    docs: [],
                  },
                  {
                    name: "Opaque",
                    modifier: 0,
                    type: {
                      tag: "map",
                      value: {
                        key: 0,
                        value: 1,
                        hashers: [{ tag: "Twox128", value: undefined }],
                      },
                    },
                    fallback: "0x",
                    docs: [],
                  },
                ],
              },
              index: 0,
              calls: undefined,
              events: undefined,
              constants: [],
              errors: undefined,
            },
          ],
          extrinsic: { type: 0, version: 4, signedExtensions: [] },
          type: 0,
          apis: [],
        },
      },
    }),
  )
}

export type FixtureBlock = BlockRef & {
  encoded: Hex
  code: Hex
  version: number
  metadata: Hex
  tries: Map<Hex | null, Map<Hex, Hex>>
}

type FixtureStorage = {
  values(block: Hex, trie: Hex | null, keys: Hex[]): Promise<(Hex | null)[]>
  page(
    block: Hex,
    trie: Hex | null,
    prefix: Hex,
    start: Hex | null,
    size: number,
  ): Promise<Hex[]>
}

export class RpcFixture {
  readonly blocks = new Map<Hex, FixtureBlock>()
  readonly requests: JsonRpcRequest<unknown[]>[] = []
  readonly base: FixtureBlock
  readonly connections = new Set<(message: JsonRpcMessage) => void>()
  best: FixtureBlock
  finalized: FixtureBlock
  genesisHash?: Hex
  discard = 0
  storageSubscriptionId: string | number = "storage"
  pauseStorage = false
  readonly pausedHeaders = new Map<Hex, Promise<void>>()
  brokenPageAt?: Hex
  maximumValueKeys = Infinity
  hiddenBlocks = new Set<Hex>()
  unsupportedMethod?: string
  storageStarted = Promise.withResolvers<void>()
  #operationId = 0

  constructor(
    private readonly storage?: FixtureStorage,
    genesisTag = 1,
  ) {
    this.base = this.block(genesisTag)
    this.best = this.base
    this.finalized = this.base
  }

  block(
    tag: number,
    parent?: FixtureBlock,
    main: Record<Hex, Hex> = {},
    child: Record<Hex, Hex> = {},
    version = 1,
  ): FixtureBlock {
    const number = parent ? parent.number + 1 : 0
    const parentHash = parent?.hash ?? zero
    const stateRoot = root(tag)
    const encoded = blockHeader.enc({
      number,
      parentHash,
      stateRoot,
      extrinsicRoot: zero,
      digests: [],
    })
    const block = {
      hash: hash(toHex(Blake2256(encoded))),
      number,
      parentHash,
      stateRoot,
      encoded: toHex(encoded),
      code: root(version + 100),
      version,
      metadata: runtimeMetadata(version === 1 ? "u16" : "u32"),
      tries: new Map([
        [null, new Map(Object.entries(main) as [Hex, Hex][])],
        ["0xab", new Map(Object.entries(child) as [Hex, Hex][])],
      ]),
    } satisfies FixtureBlock
    this.blocks.set(block.hash, block)
    return block
  }

  readonly provider: JsonRpcProvider = (receive) => {
    this.connections.add(receive)
    return {
      send: (request) => {
        this.requests.push(request)
        queueMicrotask(() => void this.#send(request, receive))
      },
      disconnect: () => {
        this.connections.delete(receive)
      },
    }
  }

  follow(result: object): void {
    for (const receive of this.connections)
      this.#notify(receive, "follow", result)
  }

  writes(block: FixtureBlock, changes: [Hex, Hex | null][]): void {
    this.rawWrites({ block: block.hash, changes })
  }

  rawWrites(result: unknown): void {
    for (const receive of this.connections)
      this.#notify(receive, this.storageSubscriptionId, result)
  }

  announce(block: FixtureBlock): void {
    this.follow({
      event: "newBlock",
      blockHash: block.hash,
      parentBlockHash: block.parentHash,
    })
  }

  select(block: FixtureBlock): void {
    this.best = block
    this.follow({ event: "bestBlockChanged", bestBlockHash: block.hash })
  }

  finalize(block: FixtureBlock, pruned: FixtureBlock[] = []): void {
    const hashes: Hex[] = []
    let cursor = block
    while (cursor.hash !== this.finalized.hash) {
      hashes.push(cursor.hash)
      const parent = this.blocks.get(cursor.parentHash)
      if (!parent)
        throw new Error("Finalized fixture block has no path to prior finality")
      cursor = parent
    }
    this.finalized = block
    this.follow({
      event: "finalized",
      finalizedBlockHashes: hashes.reverse(),
      prunedBlockHashes: pruned.map(({ hash }) => hash),
    })
  }

  #notify(
    receive: (message: JsonRpcMessage) => void,
    subscription: string | number,
    result: unknown,
  ): void {
    receive({
      jsonrpc: "2.0",
      method:
        subscription === "follow"
          ? "chainHead_v1_followEvent"
          : "state_storage",
      params: { subscription, result },
    })
  }

  async #send(
    request: JsonRpcRequest<unknown[]>,
    receive: (message: JsonRpcMessage) => void,
  ): Promise<void> {
    const { method, id: requestId, params = [] } = request
    if (requestId == null || !this.connections.has(receive)) return
    const ok = (result: unknown) =>
      receive({ jsonrpc: "2.0", id: requestId, result })
    const fail = (code: number, message: string) =>
      receive({ jsonrpc: "2.0", id: requestId, error: { code, message } })
    if (method === this.unsupportedMethod) {
      fail(-32601, "Method not found")
      return
    }

    const target = (at: unknown) => {
      const blockHash = hash(at)
      if (this.hiddenBlocks.has(blockHash))
        throw new Error("State already discarded")
      const block = this.blocks.get(blockHash)
      if (!block) throw new Error("Unknown block")
      return block
    }
    const values: FixtureStorage["values"] = async (block, trie, keys) => {
      if (this.storage) return this.storage.values(block, trie, keys)
      const entries = target(block).tries.get(trie)
      return keys.map((key) => entries?.get(key) ?? null)
    }
    try {
      switch (method) {
        case "chainSpec_v1_genesisHash":
          ok(this.genesisHash ?? this.base.hash)
          break
        case "state_subscribeStorage":
          ok(this.storageSubscriptionId)
          break
        case "chainHead_v1_unpin":
        case "chainHead_v1_unfollow":
        case "chainHead_v1_stopOperation":
        case "state_unsubscribeStorage":
          ok(null)
          break
        case "chainHead_v1_follow":
          ok("follow")
          this.#notify(receive, "follow", {
            event: "initialized",
            finalizedBlockHashes: [this.finalized.hash],
          })
          if (this.best.hash !== this.finalized.hash) {
            this.#notify(receive, "follow", {
              event: "newBlock",
              blockHash: this.best.hash,
              parentBlockHash: this.best.parentHash,
            })
          }
          this.#notify(receive, "follow", {
            event: "bestBlockChanged",
            bestBlockHash: this.best.hash,
          })
          break
        case "chainHead_v1_header":
          await this.pausedHeaders.get(hash(params[1]))
          ok(target(params[1]).encoded)
          break
        case "chain_getFinalizedHead":
          ok(this.finalized.hash)
          break
        case "chain_getBlockHash": {
          const height = Number(params[0])
          let block = this.finalized
          while (block.number > height && block.number > 0)
            block = target(block.parentHash)
          ok(block.number === height ? block.hash : null)
          break
        }
        case "chain_getBlock":
        case "chain_getHeader": {
          const block = target(params[0])
          const header = {
            parentHash: block.parentHash,
            stateRoot: block.stateRoot,
            extrinsicsRoot: zero,
            digest: { logs: [] },
            number: `0x${block.number.toString(16)}`,
          }
          ok(
            method === "chain_getBlock"
              ? { block: { header, extrinsics: [] } }
              : header,
          )
          break
        }
        case "state_getStorageHash":
          ok(target(params[1]).code)
          break
        case "state_getStorage": {
          const [key, at] = params as [Hex, Hex]
          const block = target(at)
          ok(
            key === "0x3a636f6465"
              ? block.code
              : (await values(block.hash, null, [key]))[0],
          )
          break
        }
        case "state_getRuntimeVersion":
          ok({ specName: "fixture", specVersion: target(params[0]).version })
          break
        case "state_getMetadata":
          ok(target(params[0]).metadata)
          break
        case "state_getKeysPaged":
        case "childstate_getKeysPaged": {
          const [child, scope] =
            method === "state_getKeysPaged"
              ? [null, params]
              : [
                  `0x${String(params[0]).slice(childPrefix.length)}` as Hex,
                  params.slice(1),
                ]
          const [prefix, size, cursor, at] = scope as [
            Hex,
            number,
            Hex | null,
            Hex,
          ]
          const block = target(at)
          if (cursor != null && cursor === this.brokenPageAt)
            throw new Error("Interrupted page")
          if (this.storage)
            ok(await this.storage.page(block.hash, child, prefix, cursor, size))
          else
            ok(
              [...(block.tries.get(child)?.keys() ?? [])]
                .sort()
                .filter(
                  (key) => key.startsWith(prefix) && (!cursor || key > cursor),
                )
                .slice(0, size),
            )
          break
        }
        case "state_queryStorageAt": {
          const [keys, at] = params as [Hex[], Hex]
          if (keys.length > this.maximumValueKeys) {
            fail(-32008, "Response is too big")
            break
          }
          const block = target(at)
          const result = await values(block.hash, null, keys)
          ok([
            {
              block: block.hash,
              changes: keys.map((key, index) => [key, result[index]]),
            },
          ])
          break
        }
        case "childstate_getStorageEntries": {
          const [id, keys, at] = params as [Hex, Hex[], Hex]
          if (keys.length > this.maximumValueKeys) {
            fail(-32008, "Response is too big")
            break
          }
          ok(
            await values(
              target(at).hash,
              `0x${id.slice(childPrefix.length)}`,
              keys,
            ),
          )
          break
        }
        case "chainHead_v1_storage": {
          const [, at, inputs, child] = params as [
            string,
            Hex,
            { key: Hex }[],
            Hex | null,
          ]
          const discardedItems = this.discard
          this.discard = 0
          const keys = inputs
            .slice(0, inputs.length - discardedItems)
            .map(({ key }) => key)
          const result = await values(target(at).hash, child, keys)
          const operationId = String(++this.#operationId)
          ok({ result: "started", operationId, discardedItems })
          const items = keys.flatMap((key, index) =>
            result[index] == null ? [] : [{ key, value: result[index] }],
          )
          this.#notify(receive, "follow", {
            event: "operationStorageItems",
            operationId,
            items,
          })
          this.storageStarted.resolve()
          if (!this.pauseStorage)
            this.#notify(receive, "follow", {
              event: "operationStorageDone",
              operationId,
            })
          break
        }
        default:
          fail(-32601, "Method not found")
      }
    } catch (error) {
      fail(-32000, String(error))
    }
  }
}
