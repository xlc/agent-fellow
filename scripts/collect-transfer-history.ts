import { Storage } from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { z } from "zod"
import { eventDecoder } from "../src/chain/events.ts"
import { RuntimeReader, readRpcHeader } from "../src/chain/read-runtime.ts"
import { bytes, fromHex } from "../src/chain/rpc.ts"
import { ChainError } from "../src/chain/source.ts"
import { finalizedBlocks } from "../src/governance/history.ts"
import { type Hex, hashSchema } from "../src/types.ts"
import { historyHeight, type TransferHistoryRow } from "./transfer-history.ts"

const args = z
  .tuple([z.string().min(1), hashSchema, historyHeight, historyHeight])
  .refine(([, , start, end]) => start <= end)
  .safeParse(process.argv.slice(2))
if (!args.success)
  throw new Error(
    "Usage: bun scripts/collect-transfer-history.ts <ws-rpc> <genesis-hash> <first-height> <last-height>",
  )

const [endpoint, expectedGenesis, start, end] = args.data
const client = createClient(getWsProvider(endpoint))
const runtimes = new RuntimeReader(client, 15_000)
const timestampKey = bytes(Storage("Timestamp")("Now").enc())

async function blockTimestamp(hash: Hex, signal: AbortSignal) {
  try {
    const stamp = await client.request<unknown>(
      "state_getStorage",
      [timestampKey, hash],
      signal,
    )
    const encoded = Buffer.from(fromHex(bytes(stamp)))
    if (encoded.length !== 8) return null
    const timestamp = Number(encoded.readBigUInt64LE())
    return timestamp <= 8.64e15 ? timestamp : null
  } catch {
    // Timestamp storage is only used for wall-clock reporting.
    return null
  }
}

let cached:
  | { metadata: string; decoder: ReturnType<typeof eventDecoder> }
  | undefined
try {
  const history = await finalizedBlocks(client, AbortSignal.timeout(15_000))
  if (history.genesis !== expectedGenesis)
    throw new Error("RPC genesis does not match the requested chain")
  if (end > history.tip.number)
    throw new Error("Expected a finalized height range")
  for (let number = start; number <= end; number++) {
    const signal = AbortSignal.timeout(15_000)
    let hash: Hex | null = null
    let parent: Hex | null = null
    let row: TransferHistoryRow
    const block = { genesis: history.genesis, number }
    let timestamp: number | null = null
    try {
      hash = await history.hashAt(number, signal)
      if (!hash) throw new ChainError("unavailable", "Missing finalized hash")
      const header = await readRpcHeader(client, hash, signal)
      if (header.number !== number)
        throw new ChainError("incomplete", "Header height mismatch")
      parent = header.parentHash
      const execution = await runtimes.read(header.parentHash, signal)
      if (cached?.metadata !== execution.metadataHash)
        cached = {
          metadata: execution.metadataHash,
          decoder: eventDecoder(execution.metadata),
        }
      const decoder = cached.decoder
      const [stamp, events] = await Promise.all([
        blockTimestamp(hash, signal),
        client.request<unknown>(
          "state_getStorage",
          [decoder.key, hash],
          signal,
        ),
      ])
      timestamp = stamp
      if (events === null) await runtimes.read(hash, signal)
      const transfers = decoder.nativeTransfers(
        events === null ? null : fromHex(bytes(events)),
      )
      row = { ...block, hash, parent, timestamp, transfers }
    } catch (error) {
      row = {
        ...block,
        hash,
        parent,
        timestamp,
        error: error instanceof ChainError ? error.kind : "incomplete",
      }
    }
    console.log(JSON.stringify(row))
  }
} finally {
  client.destroy()
}
