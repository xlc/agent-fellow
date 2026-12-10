import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  Blake2256,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import {
  BlockHashNotFoundError,
  type SubstrateClient,
} from "@polkadot-api/substrate-client"
import { bytes, decodeBlockHeader, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError } from "../chain/source.ts"
import type { FinalizedBody, FinalizedHistory } from "./reconcile.ts"

function missingBlock(error: unknown): null {
  if (error instanceof BlockHashNotFoundError) return null
  throw error
}

/** Bound canonical height lookups to the finalized tip observed when recovery starts. */
export async function finalizedBlocks(
  client: SubstrateClient,
  signal: AbortSignal,
) {
  const genesis = hash(
    await client.request("chainSpec_v1_genesisHash", [], signal),
  )
  const tipHash = hash(
    await client.request("chain_getFinalizedHead", [], signal),
  )
  const tip = decodeBlockHeader(
    tipHash,
    await client.archive.header(tipHash, signal),
  )
  return {
    genesis,
    tip,
    async hashAt(height, signal) {
      if (!Number.isSafeInteger(height) || height < 0 || height > tip.number)
        return null
      if (height === tip.number) return tip.hash
      const raw = await client.request("chain_getBlockHash", [height], signal)
      return raw === null ? null : hash(raw)
    },
    async block(target, signal) {
      const raw = await client.archive
        .header(target, signal)
        .catch(missingBlock)
      if (raw === null) return null
      const header = decodeBlockHeader(target, raw)
      const body = await client.archive.body(target, signal).catch(missingBlock)
      return {
        block: { hash: target, number: header.number },
        parentHash: header.parentHash,
        extrinsics: body?.map(bytes) ?? null,
      }
    },
  } satisfies Omit<FinalizedHistory, "receipt">
}

type RuntimeEvent = { type: string; value: { type: string; value?: unknown } }

/** Events live at the included block. Its parent supplies the runtime that emitted them. */
export async function extrinsicEvents(
  client: SubstrateClient,
  body: FinalizedBody,
  index: number,
  signal: AbortSignal,
) {
  const encoded = fromHex(
    bytes(await client.request("state_getMetadata", [body.parentHash], signal)),
  )
  const metadata = unifyMetadata(decAnyMetadata(encoded))
  const system = metadata.pallets.find(
    (pallet) => pallet.name === "System",
  )?.storage
  if (!system)
    throw new ChainError(
      "unsupported",
      "System storage is absent from the execution metadata",
    )
  const key = Storage(system.prefix)("Events").enc()
  const raw = bytes(
    await client.request("state_getStorage", [key, body.block.hash], signal),
  )
  const codec = getDynamicBuilder(getLookupFn(metadata)).buildStorage(
    "System",
    "Events",
  ).value
  const records = codec.dec(raw)
  if (toHex(codec.enc(records)) !== raw)
    throw new ChainError("incomplete", "Incomplete event decoding")
  const events: RuntimeEvent[] = []
  for (const { phase, event } of records) {
    if (phase.type === "ApplyExtrinsic" && phase.value === index)
      events.push(event)
  }
  return { executionMetadataHash: toHex(Blake2256(encoded)), events }
}
