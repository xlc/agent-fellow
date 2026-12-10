import assert from "node:assert/strict"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import { hash, toHex } from "../src/chain/rpc.ts"
import { extrinsicEvents, finalizedBlocks } from "../src/governance/history.ts"
import { matchingExtrinsics } from "../src/governance/reconcile.ts"

const [endpoint, expectedGenesis, height, expectedExtrinsic] =
  process.argv.slice(2)
assert(
  endpoint && expectedGenesis && height && expectedExtrinsic,
  "Provide a WebSocket endpoint, expected genesis hash, block height and extrinsic hash",
)
const number = Number(height)
assert(
  Number.isSafeInteger(number) && number > 0,
  "Use a positive block height",
)
const genesis = hash(expectedGenesis)
const extrinsicHash = hash(expectedExtrinsic)
const client = createClient(getWsProvider(endpoint))
const signal = AbortSignal.timeout(30000)
try {
  const history = await finalizedBlocks(client, signal)
  assert.equal(history.genesis, genesis)
  assert(number <= history.tip.number, "Block is not finalized")
  const block = await history.hashAt(number, signal)
  assert(block, "Canonical block is unavailable")
  const body = await history.block(block, signal)
  assert(body?.extrinsics, "Finalized body is unavailable")
  assert.equal(body.block.number, number)
  const matches = matchingExtrinsics(body.extrinsics, extrinsicHash)
  assert.equal(
    matches.length,
    1,
    "Expected exactly one matching extrinsic in the finalized body",
  )
  const [index] = matches
  assert(index !== undefined)
  const { events, executionMetadataHash } = await extrinsicEvents(
    client,
    body,
    index,
    signal,
  )
  assert(events.length, "No events for the matching extrinsic")
  console.log(
    JSON.stringify(
      {
        genesis,
        block,
        number,
        parent: body.parentHash,
        executionMetadataHash,
        extrinsicHash,
        index,
        events,
      },
      (_, value) =>
        typeof value === "bigint"
          ? String(value)
          : value instanceof Uint8Array
            ? toHex(value)
            : value,
    ),
  )
} finally {
  client.destroy()
}
