import { Storage } from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { eventDecoder } from "../src/chain/events.ts"
import { RuntimeReader, readRpcHeader } from "../src/chain/read-runtime.ts"
import { bytes, fromHex } from "../src/chain/rpc.ts"
import { ChainError } from "../src/chain/source.ts"
import { finalizedBlocks } from "../src/governance/history.ts"
import { type Hex, hashSchema } from "../src/types.ts"

const [endpoint, genesis, from, through] = process.argv.slice(2)
const start = Number(from)
const end = Number(through)
const expectedGenesis = hashSchema.safeParse(genesis)
if (
  !endpoint ||
  !expectedGenesis.success ||
  !Number.isSafeInteger(start) ||
  !Number.isSafeInteger(end) ||
  start < 1 ||
  end < start
)
  throw new Error(
    "Usage: bun scripts/collect-transfer-history.ts <ws-rpc> <genesis-hash> <first-height> <last-height>",
  )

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
  if (history.genesis !== expectedGenesis.data)
    throw new Error("RPC genesis does not match the requested chain")
  if (end > history.tip.number)
    throw new Error("Expected a finalized height range")
  for (let number = start; number <= end; number++) {
    const signal = AbortSignal.timeout(15_000)
    let hash: Awaited<ReturnType<typeof history.hashAt>> = null
    let parent: string | null = null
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
      console.log(
        JSON.stringify({
          genesis: history.genesis,
          number,
          hash,
          parent,
          timestamp,
          transfers,
        }),
      )
    } catch (error) {
      console.log(
        JSON.stringify({
          genesis: history.genesis,
          number,
          hash,
          parent,
          timestamp,
          error: error instanceof ChainError ? error.kind : "incomplete",
        }),
      )
    }
  }
} finally {
  client.destroy()
}
