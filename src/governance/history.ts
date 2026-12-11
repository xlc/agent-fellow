import {
  denormalizeLookup,
  getDynamicBuilder,
  getLookupCodecBuilder,
  getLookupFn,
} from "@polkadot-api/metadata-builders"
import {
  AccountId,
  Blake2256,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import type { SubstrateClient } from "@polkadot-api/substrate-client"
import { z } from "zod"
import { decodeStorageValue } from "../chain/codecs.ts"
import { collectivesGenesis } from "../chain/polkadot-genesis.ts"
import { bytes, decodeRpcHeader, fromHex, hash, toHex } from "../chain/rpc.ts"
import { ChainError } from "../chain/source.ts"
import { fellowshipReceipt } from "./fellowship-receipt.ts"
import { fellowshipReferenda } from "./fellowship-referenda.ts"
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
    async receipt(body, index, operation, signal) {
      if (genesis !== collectivesGenesis) return null
      const { executionMetadataHash, events } = await extrinsicEvents(
        client,
        body,
        index,
        signal,
      )
      // Execution metadata from the finalized Collectives submission and vote samples.
      if (
        executionMetadataHash !==
          "0x3d357fa6dc70ac9456ef761602aec0a1d9197d8b3a6453299c704866c80f5a1e" &&
        executionMetadataHash !==
          "0x4bc863accafb1cd5307c534b22ce9b04521e23d70eb69a9c47baea89ea302d00"
      )
        return null
      return fellowshipReceipt(
        events,
        operation,
        () => fellowshipReferenda(client, body.block.hash, signal),
        signal,
      )
    },
  } satisfies FinalizedHistory
}

export type RuntimeEvent = {
  type: string
  value: { type: string; value?: unknown }
}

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
  const entry = system?.items.find((item) => item.name === "Events")
  if (!system || entry?.type.tag !== "plain")
    throw new ChainError(
      "unsupported",
      "System.Events is absent or not plain storage in the execution metadata",
    )
  const key = Storage(system.prefix)("Events").enc()
  const raw = bytes(
    await client.request("state_getStorage", [key, body.block.hash], signal),
  )
  // DispatchError.Module stores a pallet index and four error bytes, including padding.
  // Preserve their wire layout when verifying that the entire event vector round-trips.
  const { ss58Prefix } = getDynamicBuilder(getLookupFn(metadata))
  const codec = getLookupCodecBuilder(
    denormalizeLookup(metadata.lookup),
    AccountId(ss58Prefix),
  )(entry.type.value)
  const records = decodeStorageValue(codec, fromHex(raw))
  const events: RuntimeEvent[] = []
  for (const { phase, event } of records) {
    if (phase.type === "ApplyExtrinsic" && phase.value === index)
      events.push(event)
  }
  return { executionMetadataHash: toHex(Blake2256(encoded)), events }
}
