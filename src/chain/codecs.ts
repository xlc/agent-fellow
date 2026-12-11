import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders"
import {
  type Codec,
  decAnyMetadata,
  Storage,
  unifyMetadata,
} from "@polkadot-api/substrate-bindings"
import { bytes } from "./rpc.ts"
import { ChainError, type Hex, type RuntimeDescriptor } from "./source.ts"
import { storageLayout } from "./storage-layout.ts"

/** Reject trailing bytes and values that do not round-trip under the selected storage layout. */
export function decodeStorageValue<T>(codec: Codec<T>, raw: Uint8Array): T {
  const decoded = codec.dec(raw)
  if (Buffer.compare(codec.enc(decoded), raw) !== 0)
    throw new ChainError("incomplete", "Invalid SCALE storage value")
  return decoded
}

export type StorageCodec = {
  readonly layout: Hex
  readonly identity: string
  readonly fallback: unknown
  readonly keyDecodable: boolean
  key(...args: readonly unknown[]): Hex
  prefix(...args: unknown[]): Hex
  decodeKey(key: Hex): readonly unknown[] | null
  decode(value: Uint8Array): unknown
}

const reversibleHashers = new Set([
  "Identity",
  "Blake2128Concat",
  "Twox64Concat",
])

export class StorageCodecs {
  readonly #metadata = new Map<Hex, ReturnType<typeof buildMetadataCodecs>>()

  get(
    runtime: Pick<RuntimeDescriptor, "metadata" | "metadataHash">,
    pallet: string,
    entry: string,
  ): StorageCodec {
    const codec = this.find(runtime, pallet, entry)
    if (!codec)
      throw new ChainError(
        "unsupported",
        `Unsupported storage codec for ${pallet}.${entry}`,
      )
    return codec
  }

  find(
    runtime: Pick<RuntimeDescriptor, "metadata" | "metadataHash">,
    pallet: string,
    entry: string,
  ): StorageCodec | undefined {
    try {
      let cached = this.#metadata.get(runtime.metadataHash)
      if (!cached) {
        cached = buildMetadataCodecs(runtime.metadata)
        if (this.#metadata.size >= 8) {
          const oldest = this.#metadata.keys().next()
          if (!oldest.done) this.#metadata.delete(oldest.value)
        }
        this.#metadata.set(runtime.metadataHash, cached)
      }
      return cached(pallet, entry, runtime.metadataHash)
    } catch (cause) {
      throw new ChainError(
        "unsupported",
        `Unsupported storage codec for ${pallet}.${entry}`,
        { cause },
      )
    }
  }
}

function buildMetadataCodecs(raw: Uint8Array) {
  const metadata = unifyMetadata(decAnyMetadata(raw))
  const builder = getDynamicBuilder(getLookupFn(metadata))
  const entries = new Map<string, StorageCodec>()
  return (
    pallet: string,
    entry: string,
    identity: Hex,
  ): StorageCodec | undefined => {
    const id = JSON.stringify([pallet, entry])
    const existing = entries.get(id)
    if (existing) return existing
    const storage = metadata.pallets.find(
      (item) => item.name === pallet,
    )?.storage
    const item = storage?.items.find((item) => item.name === entry)
    if (!storage || !item) return undefined
    const codec = builder.buildStorage(pallet, entry)
    const actualPrefix = Storage(storage.prefix)(entry).enc()
    const builderPrefix = codec.keys.enc()
    const invertible =
      item.type.tag === "plain" ||
      item.type.value.hashers.every(({ tag }) => reversibleHashers.has(tag))

    const prefix = (...args: unknown[]): Hex => {
      if (args.length > codec.len)
        throw new Error("Too many storage key arguments")
      return bytes(
        actualPrefix + codec.keys.enc(...args).slice(builderPrefix.length),
      )
    }
    const result: StorageCodec = {
      identity: JSON.stringify([identity, pallet, entry]),
      layout: storageLayout(metadata.lookup, storage, item),
      fallback: codec.fallback,
      keyDecodable: invertible,
      prefix,
      key(...args) {
        if (args.length !== codec.len)
          throw new Error("Incorrect storage key arity")
        return prefix(...args)
      },
      decodeKey(key) {
        const normalized = bytes(key)
        if (!normalized.startsWith(actualPrefix))
          throw new Error("Key is outside this storage entry")
        if (!invertible) return null
        const args: unknown[] = codec.keys.dec(
          builderPrefix + normalized.slice(actualPrefix.length),
        )
        if (prefix(...args) !== normalized)
          throw new Error("Invalid encoded storage key")
        return args
      },
      decode(value) {
        return decodeStorageValue(codec.value, value)
      },
    }
    entries.set(id, result)
    return result
  }
}
