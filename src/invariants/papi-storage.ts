import { Blake2256 } from "@polkadot-api/substrate-bindings"
import type { ChainDefinition, StorageDescriptor } from "polkadot-api"
import { type StorageCodec, StorageCodecs } from "../chain/codecs.ts"
import { toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"
import type { MapDescriptor, ValueDescriptor } from "../reactive/storage.ts"
import type { InvariantLevel, RuntimeContext } from "./definition.ts"
import {
  type CheckProfile,
  defineStorageCheck,
  type Evaluate,
} from "./storage.ts"

type EntryCodec<Args extends readonly unknown[], T> = Omit<
  StorageCodec,
  "decode" | "key"
> & {
  decode(raw: Uint8Array): T
  key(...args: Args): Hex
}

export function storageValue<Args extends readonly unknown[], T>(
  codec: EntryCodec<Args, T>,
  ...args: Args
): ValueDescriptor<T> {
  return { address: { childTrie: null, key: codec.key(...args) }, codec }
}

export function keyedStorage<Args extends readonly unknown[], T>(
  codec: EntryCodec<Args, T>,
): MapDescriptor<Args, T> {
  if (!codec.keyDecodable)
    throw new ChainError(
      "unsupported",
      "Storage keys cannot be decoded for a keyed check",
    )
  return {
    childTrie: null,
    prefix: codec.prefix(),
    codec,
    encode: (args) => codec.key(...args),
    decodeKey(key) {
      const args = codec.decodeKey(key)
      if (!args) throw new Error("Missing decoded storage key")
      return args as Args
    },
  }
}

export type StorageEntry<Args extends readonly unknown[], T> = {
  resolve(runtime: RuntimeContext, codecs: StorageCodecs): EntryCodec<Args, T>
  resolveIfPresent(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): EntryCodec<Args, T> | undefined
}

type ReadEntry<Args extends unknown[], T, Optional extends boolean> = ((
  ...args: Args
) => () => T | (true extends Optional ? undefined : never)) &
  ([] extends Args
    ? unknown
    : {
        sum(project: (value: T) => bigint): () => bigint
        count(predicate: (value: T) => boolean): () => bigint
      })

type Entries<Storage> = {
  [P in keyof Storage]: {
    [E in keyof Storage[P]]: Storage[P][E] extends StorageDescriptor<
      infer Args,
      infer T,
      boolean,
      string
    >
      ? StorageEntry<Args, T>
      : never
  }
}

type Queries<Storage> = {
  [P in keyof Storage]: {
    [E in keyof Storage[P]]: Storage[P][E] extends StorageDescriptor<
      infer Args,
      infer T,
      infer Optional,
      string
    >
      ? ReadEntry<Args, T, Optional>
      : never
  }
}

function properties(load: (name: string) => unknown) {
  return new Proxy(
    {},
    {
      get: (_, name) => (typeof name === "string" ? load(name) : undefined),
    },
  )
}

function storagePaths<T>(load: (pallet: string, item: string) => unknown): T {
  // The generated descriptors and reference metadata come from the same runtime.
  return properties((pallet) => properties((item) => load(pallet, item))) as T
}

async function loadReference(descriptor: ChainDefinition) {
  const metadata = await descriptor.getMetadata()
  const baseline = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const codecs = new StorageCodecs()
  return (pallet: string, item: string) => codecs.get(baseline, pallet, item)
}

// Check modules load concurrently. Share only the generated reference, never the installed runtime.
const references = new WeakMap<
  ChainDefinition,
  ReturnType<typeof loadReference>
>()

export async function storageFor<D extends ChainDefinition>(descriptor: D) {
  type Storage = D["descriptors"]["pallets"]["__storage"]
  let pending = references.get(descriptor)
  if (!pending) {
    pending = loadReference(descriptor).catch((error) => {
      references.delete(descriptor)
      throw error
    })
    references.set(descriptor, pending)
  }
  const referenceFor = await pending
  function entry(
    pallet: string,
    item: string,
  ): StorageEntry<unknown[], unknown> {
    const reference = referenceFor(pallet, item)
    function bind(actual: StorageCodec) {
      if (actual.layout !== reference.layout)
        throw new ChainError(
          "unsupported",
          `Unknown storage layout for ${pallet}.${item}`,
        )
      // Generated types describe this codec's decoded representation.
      return reference
    }
    return {
      resolve(runtime, codecs) {
        return bind(codecs.get(runtime.installed, pallet, item))
      },
      resolveIfPresent(runtime, codecs) {
        const actual = codecs.find(runtime.installed, pallet, item)
        return actual && bind(actual)
      },
    }
  }

  function checks(profile: CheckProfile = {}) {
    return (
      level: InvariantLevel,
      setup: (queries: Queries<Storage>) => Evaluate,
      overrides?: CheckProfile,
    ) =>
      defineStorageCheck(
        level,
        { ...profile, ...overrides },
        (reads, runtime, codecs) => {
          const queries = storagePaths<Queries<Storage>>((pallet, item) => {
            const resolve = () => entry(pallet, item).resolve(runtime, codecs)
            const read = (...args: unknown[]) => {
              const codec = resolve()
              return reads.value({
                address: { childTrie: null, key: codec.key(...args) },
                codec,
                whenMissing: () => codec.fallback,
              })
            }
            read.sum = (project: (value: unknown) => bigint) => {
              const codec = resolve()
              return reads.sum(`${pallet}.${item}`, codec.prefix(), (raw) =>
                project(codec.decode(raw)),
              )
            }
            read.count = (predicate: (value: unknown) => boolean) =>
              read.sum((value) => (predicate(value) ? 1n : 0n))
            return read
          })
          return setup(queries)
        },
      )
  }

  return { entries: storagePaths<Entries<Storage>>(entry), checks }
}
