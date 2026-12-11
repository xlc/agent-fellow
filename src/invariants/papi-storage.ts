import { Blake2256, type Codec } from "@polkadot-api/substrate-bindings"
import {
  type ChainDefinition,
  getTypedCodecs,
  type StorageDescriptor,
} from "polkadot-api"
import {
  decodeStorageValue,
  type StorageCodec,
  StorageCodecs,
} from "../chain/codecs.ts"
import { toHex } from "../chain/rpc.ts"
import { ChainError, type Hex } from "../chain/source.ts"
import type { RuntimeContext } from "./definition.ts"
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

export type StorageEntry<Args extends readonly unknown[], T> = {
  resolve(runtime: RuntimeContext, codecs: StorageCodecs): EntryCodec<Args, T>
  resolveIfPresent(
    runtime: RuntimeContext,
    codecs: StorageCodecs,
  ): EntryCodec<Args, T> | undefined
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

type Pallet<D extends ChainDefinition> = keyof PapiQueries<D> & string
type Entry<
  D extends ChainDefinition,
  P extends Pallet<D>,
> = keyof PapiQueries<D>[P] & string
type Query<
  D extends ChainDefinition,
  P extends Pallet<D>,
  E extends Entry<D, P>,
> = PapiQueries<D>[P][E]
type Absence<
  D extends ChainDefinition,
  P extends Pallet<D>,
  E extends Entry<D, P>,
> =
  D["descriptors"]["pallets"]["__storage"][P][E] extends StorageDescriptor<
    infer _Args,
    infer _Value,
    false,
    infer _Opaque
  >
    ? never
    : undefined

type ReadEntry<Args extends readonly unknown[], T, Missing> = ((
  ...args: Args
) => () => T | Missing) &
  ([] extends Args
    ? unknown
    : {
        sum(project: (value: T) => bigint): () => bigint
        count(predicate: (value: T) => boolean): () => bigint
      })

type Entries<D extends ChainDefinition> = {
  [P in Pallet<D>]: {
    [E in Entry<D, P>]: StorageEntry<
      KeyArgs<Query<D, P, E>>,
      Decoded<Query<D, P, E>>
    >
  }
}

type Queries<D extends ChainDefinition> = {
  [P in Pallet<D>]: {
    [E in Entry<D, P>]: ReadEntry<
      KeyArgs<Query<D, P, E>>,
      Decoded<Query<D, P, E>>,
      Absence<D, P, E>
    >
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

function storagePaths<D extends ChainDefinition, T>(
  load: <P extends Pallet<D>, E extends Entry<D, P>>(
    pallet: P,
    item: E,
  ) => unknown,
): T {
  // The descriptor types and metadata lookup refer to the same pallet and entry names.
  return properties((pallet) =>
    properties((item) =>
      load(pallet as Pallet<D>, item as Entry<D, Pallet<D>>),
    ),
  ) as T
}

export async function storageFor<D extends ChainDefinition>(descriptor: D) {
  const [{ query }, metadata] = await Promise.all([
    getTypedCodecs(descriptor),
    descriptor.getMetadata(),
  ])
  const baseline = { metadata, metadataHash: toHex(Blake2256(metadata)) }
  const references = new StorageCodecs()
  function entry<P extends Pallet<D>, E extends Entry<D, P>>(
    pallet: P,
    entry: E,
  ): StorageEntry<
    KeyArgs<PapiQueries<D>[P][E]>,
    Decoded<PapiQueries<D>[P][E]>
  > {
    type Selected = Query<D, P, E>
    // PAPI's mapped type ties the value codec to the selected descriptor entry.
    const { value } = query[pallet][entry] as {
      value: Codec<Decoded<Selected>>
    }
    const reference = references.get(baseline, pallet, entry)
    const bound = {
      ...reference,
      decode: (raw: Uint8Array) => decodeStorageValue(value, raw),
    }
    function bind(actual: StorageCodec) {
      if (actual.layout !== reference.layout)
        throw new ChainError(
          "unsupported",
          `Unknown storage layout for ${pallet}.${entry}`,
        )
      return bound
    }
    return {
      resolve(runtime, codecs) {
        return bind(codecs.get(runtime.installed, pallet, entry))
      },
      resolveIfPresent(runtime, codecs) {
        const actual = codecs.find(runtime.installed, pallet, entry)
        return actual && bind(actual)
      },
    }
  }

  function checks(profile: CheckProfile = {}) {
    return (
      id: string,
      setup: (queries: Queries<D>) => Evaluate,
      overrides?: CheckProfile,
    ) =>
      defineStorageCheck(
        id,
        { ...profile, ...overrides },
        (reads, runtime, codecs) =>
          setup(
            storagePaths<D, Queries<D>>((pallet, item) => {
              type Selected = Query<D, typeof pallet, typeof item>
              const resolve = () => entry(pallet, item).resolve(runtime, codecs)
              const read = (...args: KeyArgs<Selected>) => {
                const codec = resolve()
                return reads.value({
                  address: { childTrie: null, key: codec.key(...args) },
                  codec,
                  whenMissing: () => codec.fallback,
                })
              }
              read.sum = (project: (value: Decoded<Selected>) => bigint) => {
                const codec = resolve()
                return reads.sum(`${pallet}.${item}`, codec.prefix(), (raw) =>
                  project(codec.decode(raw)),
                )
              }
              read.count = (predicate: (value: Decoded<Selected>) => boolean) =>
                read.sum((value) => (predicate(value) ? 1n : 0n))
              return read
            }),
          ),
      )
  }

  return { entries: storagePaths<D, Entries<D>>(entry), checks }
}
