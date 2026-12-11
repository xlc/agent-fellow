import { Blake2256, type Codec } from "@polkadot-api/substrate-bindings"
import { type ChainDefinition, getTypedCodecs } from "polkadot-api"
import {
  decodeStorageValue,
  type StorageCodec,
  StorageCodecs,
} from "../chain/codecs.ts"
import { toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"
import type { RuntimeContext } from "./definition.ts"

export type StorageEntry<Args extends readonly unknown[], T> = {
  readonly args: Pick<Codec<Args>, "dec">
  resolve(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): Omit<StorageCodec, "decode" | "key"> & {
    decode(raw: Uint8Array): T
    key(...args: Args): Hex
  }
}

type PapiQueries<D extends ChainDefinition> = Awaited<
  ReturnType<typeof getTypedCodecs<D>>
>["query"]

type KeyArgs<Query> = Query extends {
  args: Codec<infer Args extends readonly unknown[]>
}
  ? Args
  : never
type Decoded<Query> = Query extends { value: Codec<infer T> } ? T : never

export async function storageFor<D extends ChainDefinition>(descriptor: D) {
  const [{ query }, metadata] = await Promise.all([
    getTypedCodecs(descriptor),
    descriptor.getMetadata(),
  ])
  const baseline = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const references = new StorageCodecs()
  return <
    P extends keyof PapiQueries<D> & string,
    E extends keyof PapiQueries<D>[P] & string,
  >(
    pallet: P,
    entry: E,
  ): StorageEntry<
    KeyArgs<PapiQueries<D>[P][E]>,
    Decoded<PapiQueries<D>[P][E]>
  > => {
    type Query = PapiQueries<D>[P][E]
    // PAPI's mapped type ties both codecs to the selected descriptor entry.
    const { args, value } = query[pallet][entry] as {
      args: Codec<KeyArgs<Query>>
      value: Codec<Decoded<Query>>
    }
    const reference = references.get(baseline, pallet, entry)
    const bound = {
      ...reference,
      decode: (raw: Uint8Array) => decodeStorageValue(value, raw),
    }
    return {
      args,
      resolve(runtime, codecs) {
        const actual = codecs.get(runtime.installed, pallet, entry)
        if (actual.layout !== reference.layout)
          throw new ChainError(
            "unsupported",
            `Unknown storage layout for ${pallet}.${entry}`,
          )
        return bound
      },
    }
  }
}
