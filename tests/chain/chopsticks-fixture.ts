import { createInterface } from "node:readline"
import {
  StorageLayer,
  StorageValueKind,
  setup,
} from "@acala-network/chopsticks-core"
import { SqliteDatabase } from "@acala-network/chopsticks-db"
import type { Hex } from "../../src/types.ts"

const common = new StorageLayer()
common.setAll({ "0xaa01": "0x01", "0xaa02": "0xff" })
const left = new StorageLayer(common)
left.setAll({ "0xaa01": "0x10", "0xaa03": "0x30" })
const right = new StorageLayer(common)
right.setAll({ "0xaa01": "0x20", "0xaa02": null, "0xaa04": "0x40" })
const tip = new StorageLayer(right)
tip.setAll({ "0xaa04": "0x41" })
const blocks = new Map(Object.entries({ common, left, right, tip }))

export type PinnedBlockRequest = {
  branch: Hex
  number: number
  genesis: Hex
  endpoint: string
  dbPath: string
  keys: Hex[]
}

export type PinnedRuntime = {
  specName: string
  specVersion: number
  codeHash: Hex
  metadata: Hex
}

export type Request = { branch: string } & (
  | { kind: "values"; keys: string[] }
  | { kind: "page"; prefix: string; cursor: string | null; size: number }
  | ({ kind: "pin" } & PinnedBlockRequest)
  | {
      kind: "overlay"
      parent?: string
      rows: [string, string | null][]
    }
)

async function pin(request: PinnedBlockRequest): Promise<PinnedRuntime> {
  if (blocks.has(request.branch))
    throw new Error(`Duplicate Chopsticks branch ${request.branch}`)
  const db = new SqliteDatabase(request.dbPath)
  const chain = await setup({
    endpoint: request.endpoint,
    block: request.branch,
    db,
  })
  try {
    const genesis = await chain.api.getBlockHash(0)
    if (genesis !== request.genesis || chain.head.number !== request.number)
      throw new Error(`Unexpected chain or height for block ${request.branch}`)

    async function runtimeRpc<T>(
      method: string,
      params: unknown[],
    ): Promise<T> {
      const key = JSON.stringify(params)
      const cached = await db.queryRpcCall(request.genesis, method, key)
      if (cached !== null) return JSON.parse(cached)
      const result = await chain.api.send<T>(method, params)
      await db.saveRpcCall(request.genesis, method, key, JSON.stringify(result))
      return result
    }

    const [metadata, codeHash, version, values] = await Promise.all([
      runtimeRpc<Hex>("state_getMetadata", [request.branch]),
      runtimeRpc<Hex>("state_getStorageHash", ["0x3a636f6465", request.branch]),
      runtimeRpc<Pick<PinnedRuntime, "specName" | "specVersion">>(
        "state_getRuntimeVersion",
        [request.branch],
      ),
      chain.head.getMany(request.keys),
    ])
    const storage = new StorageLayer()
    storage.setAll(
      request.keys.map((key, index): [Hex, Hex | null] => [
        key,
        values[index] ?? null,
      ]),
    )
    blocks.set(request.branch, storage)
    return { ...version, codeHash, metadata }
  } finally {
    await chain.close()
  }
}

for await (const line of createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})) {
  const request: Request = JSON.parse(line)
  if (request.kind === "pin") {
    process.stdout.write(`${JSON.stringify(await pin(request))}\n`)
    continue
  }
  if (request.kind === "overlay") {
    const parent =
      request.parent === undefined ? undefined : blocks.get(request.parent)
    if (request.parent !== undefined && !parent)
      throw new Error(`Unknown Chopsticks parent ${request.parent}`)
    if (blocks.has(request.branch))
      throw new Error(`Duplicate Chopsticks branch ${request.branch}`)
    const overlay = new StorageLayer(parent)
    overlay.setAll(request.rows)
    blocks.set(request.branch, overlay)
    process.stdout.write("null\n")
    continue
  }
  const storage = blocks.get(request.branch)
  if (!storage) throw new Error(`Unknown Chopsticks branch ${request.branch}`)
  const result =
    request.kind === "values"
      ? (await storage.getMany(request.keys, false)).map((value) =>
          value === StorageValueKind.Deleted ? null : (value ?? null),
        )
      : await storage.getKeysPaged(
          request.prefix,
          request.size,
          request.cursor ?? "0x",
        )
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
