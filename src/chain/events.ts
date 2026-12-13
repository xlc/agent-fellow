import {
  denormalizeLookup,
  getDynamicBuilder,
  getLookupCodecBuilder,
  getLookupFn,
} from "@polkadot-api/metadata-builders"
import {
  AccountId,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { z } from "zod"
import { decodeStorageValue } from "./codecs.ts"
import { bytes, fromHex } from "./rpc.ts"
import { ChainError } from "./source.ts"

const phase = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ApplyExtrinsic"), value: z.int().nonnegative() }),
  z.object({ type: z.literal("Initialization") }),
  z.object({ type: z.literal("Finalization") }),
])
const runtimeEvent = z.object({
  type: z.string(),
  value: z.object({ type: z.string(), value: z.unknown().optional() }),
})
export type RuntimeEvent = z.output<typeof runtimeEvent>

const records = z.array(z.object({ phase, event: runtimeEvent }))
const transfer = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  amount: z.bigint().nonnegative(),
})

export const nativeTransferSchema = z.strictObject({
  index: z.int().nonnegative(),
  phase,
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  amount: z.string().regex(/^(?:0|[1-9][0-9]{0,38})$/),
})
export type NativeTransfer = z.output<typeof nativeTransferSchema>

export function eventDecoder(encoded: Uint8Array) {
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

  // Keep DispatchError.Module padding so the entire event vector can round-trip.
  const { ss58Prefix } = getDynamicBuilder(getLookupFn(metadata))
  const codec = getLookupCodecBuilder(
    denormalizeLookup(metadata.lookup),
    AccountId(ss58Prefix),
  )(entry.type.value)
  const fallback = fromHex(bytes(entry.fallback))
  const pallet = metadata.pallets.find(({ name }) => name === "Balances")
  const events = pallet?.events && metadata.lookup[pallet.events.type]?.def
  const fields =
    events?.tag === "variant"
      ? events.value.find(({ name }) => name === "Transfer")?.fields
      : undefined
  const amount = fields?.find(({ name }) => name === "amount")
  const balance = amount && metadata.lookup[amount.type]?.def
  const supportsNativeTransfer =
    balance?.tag === "primitive" &&
    balance.value.tag === "u128" &&
    ["from", "to"].every((name) => {
      const field = fields?.find((entry) => entry.name === name)
      return field && metadata.lookup[field.type]?.path.at(-1) === "AccountId32"
    })

  function decode(raw: Uint8Array | null) {
    const result = records.safeParse(decodeStorageValue(codec, raw ?? fallback))
    if (!result.success)
      throw new ChainError("unsupported", "Unsupported System.Events records")
    return result.data
  }

  return {
    key: bytes(Storage(system.prefix)("Events").enc()),
    decode,
    nativeTransfers(raw: Uint8Array | null): NativeTransfer[] {
      if (!supportsNativeTransfer)
        throw new ChainError(
          "unsupported",
          "Unsupported Balances.Transfer event",
        )
      return decode(raw).flatMap(({ event, phase }, index) => {
        if (event.type !== "Balances" || event.value.type !== "Transfer")
          return []
        const result = transfer.safeParse(event.value.value)
        if (!result.success)
          throw new ChainError(
            "unsupported",
            "Unsupported Balances.Transfer payload",
          )
        const { amount, from, to } = result.data
        return [{ index, phase, from, to, amount: amount.toString() }]
      })
    },
  }
}
