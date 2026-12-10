import assert from "node:assert/strict"
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  Blake2256,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { createClient } from "@polkadot-api/substrate-client"
import { getWsProvider } from "@polkadot-api/ws-provider"
import {
  bytes,
  decodeBlockHeader,
  fromHex,
  hash,
  toHex,
} from "../src/chain/rpc.ts"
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
  assert.equal(
    await client.request("chainSpec_v1_genesisHash", [], signal),
    genesis,
  )
  assert(
    number <= (await client.archive.finalizedHeight(signal)),
    "Block is not finalized",
  )
  const block = hash(
    await client.request("chain_getBlockHash", [number], signal),
  )
  const header = decodeBlockHeader(
    block,
    await client.archive.header(block, signal),
  )
  assert.equal(header.number, number)
  const body = await client.archive.body(block, signal)
  const matches = matchingExtrinsics(body, extrinsicHash)
  assert.equal(
    matches.length,
    1,
    "Expected exactly one matching extrinsic in the finalized body",
  )
  const [index] = matches
  const parent = header.parentHash
  const encodedMetadata = fromHex(
    bytes(await client.request("state_getMetadata", [parent], signal)),
  )
  const metadata = unifyMetadata(decAnyMetadata(encodedMetadata))
  const system = metadata.pallets.find(
    (pallet) => pallet.name === "System",
  )?.storage
  assert(system, "System storage is absent from the execution metadata")
  const key = Storage(system.prefix)("Events").enc()
  const raw = bytes(
    await client.request("state_getStorage", [key, block], signal),
  )
  const codec = getDynamicBuilder(getLookupFn(metadata)).buildStorage(
    "System",
    "Events",
  ).value
  const records = codec.dec(raw)
  assert.equal(toHex(codec.enc(records)), raw, "Incomplete event decoding")
  const events = []
  for (const { phase, event } of records) {
    if (phase.type === "ApplyExtrinsic" && phase.value === index)
      events.push(event)
  }
  assert(events.length, "No events for the matching extrinsic")
  console.log(
    JSON.stringify(
      {
        genesis,
        block,
        number,
        parent,
        executionMetadataHash: toHex(Blake2256(encodedMetadata)),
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
