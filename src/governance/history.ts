import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  Blake2256,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import type { SubstrateClient } from "@polkadot-api/substrate-client"
import { z } from "zod"
import { bytes, decodeRpcHeader, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError } from "../chain/source.ts"
import type { FinalizedBody, FinalizedHistory } from "./reconcile.ts"

const signedBlock = z.object({
  block: z.object({ header: z.unknown(), extrinsics: z.array(z.string()) }),
})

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
  const tip = decodeRpcHeader(
    tipHash,
    await client.request("chain_getHeader", [tipHash], signal),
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
      const raw = await client.request("chain_getBlock", [target], signal)
      const body = raw === null ? null : signedBlock.parse(raw).block
      // A pruned body may still have a retained header linking to its parent.
      const header = body
        ? body.header
        : await client.request("chain_getHeader", [target], signal)
      if (header === null) return null
      const block = decodeRpcHeader(target, header)
      return {
        block: { hash: target, number: block.number },
        parentHash: block.parentHash,
        extrinsics: body?.extrinsics.map(bytes) ?? null,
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
