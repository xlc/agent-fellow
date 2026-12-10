import { bytes } from "../chain/rpc.ts"
import type { Hex, StorageAddress, WatchPlan } from "../chain/source.ts"
import {
  addressId,
  canonicalAddress,
  normalizePrefix,
  PrefixIndex,
  type StoragePrefix,
} from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import { AtomTable } from "./atoms.ts"
import { Collection, type ReactiveMap } from "./collection.ts"
import {
  type Attempt,
  attempt,
  TracedValue,
  unwrap,
  type Value,
} from "./computed.ts"
import type { Dependency } from "./provenance.ts"
import type { Scope, WorkQueue } from "./scope.ts"

type Decoder<T> = { readonly identity: string; decode(bytes: Uint8Array): T }
export type ValueDescriptor<T> = {
  readonly address: StorageAddress
  readonly codec: Decoder<T>
}
export type MapDescriptor<K, V> = StoragePrefix & {
  readonly codec: Decoder<V>
  encode(key: K): Hex
  decodeKey(key: Hex): K
}

export class WatchCoverage {
  readonly #keys = new Set<string>()
  readonly #prefixes = new PrefixIndex<true>()
  readonly keys: readonly StorageAddress[]
  readonly prefixes: readonly StoragePrefix[]

  constructor(watch: WatchPlan) {
    this.keys = watch.keys.map(canonicalAddress)
    this.prefixes = [
      ...watch.mainTriePrefixes.map((prefix) => ({ childTrie: null, prefix })),
      ...(watch.childTriePrefixes ?? []),
    ].map(normalizePrefix)
    for (const key of this.keys) this.#keys.add(addressId(key))
    for (const prefix of this.prefixes) this.#prefixes.register(prefix, true)
  }

  coversKey(address: StorageAddress): boolean {
    return (
      this.#keys.has(addressId(address)) ||
      this.#prefixes.match(address)[Symbol.iterator]().next().value === true
    )
  }

  coversPrefix({ childTrie, prefix }: StoragePrefix): boolean {
    return (
      this.#prefixes.match({ childTrie, key: prefix })[Symbol.iterator]().next()
        .value === true
    )
  }

  covers(other: WatchCoverage): boolean {
    return (
      other.keys.every((key) => this.coversKey(key)) &&
      other.prefixes.every((prefix) => this.coversPrefix(prefix))
    )
  }
}

export interface ControlStorage {
  value<T>(
    descriptor: ValueDescriptor<T> & { readonly whenMissing: () => T },
  ): Value<T>
  value<T>(descriptor: ValueDescriptor<T>): Value<T | undefined>
}

export interface BranchStorage extends ControlStorage {
  map<K, V>(descriptor: MapDescriptor<K, V>): ReactiveMap<K, V>
}

export class StorageViews {
  readonly #presence: AtomTable<string>
  readonly #decoded: AtomTable<string, Attempt<unknown>>
  readonly #decodeKeys = new Map<string, Set<string>>()
  readonly #members: AtomTable<string>
  readonly #indexed = new Map<string, ReturnType<StateStore["watchPrefix"]>>()
  readonly #unsubscribe: () => void

  constructor(
    private readonly raw: StateStore,
    private readonly work: WorkQueue,
  ) {
    this.#presence = new AtomTable(work)
    this.#members = new AtomTable(work, {
      start: (id) => {
        const [trie, prefix] = splitIndex(id)
        const lease = raw.watchPrefix(
          {
            childTrie: trie === "" ? null : bytes(trie),
            prefix: bytes(prefix),
          },
          () => this.#members.changed(id),
        )
        this.#indexed.set(id, lease)
      },
      stop: (id) => {
        this.#indexed.get(id)?.dispose()
        this.#indexed.delete(id)
      },
    })
    this.#decoded = new AtomTable(work, {
      cached: true,
      start: (key) => {
        const id = key.slice(0, key.indexOf("|"))
        const codecs = this.#decodeKeys.get(id) ?? new Set()
        codecs.add(key)
        this.#decodeKeys.set(id, codecs)
      },
      stop: (key) => {
        const id = key.slice(0, key.indexOf("|"))
        const codecs = this.#decodeKeys.get(id)
        codecs?.delete(key)
        if (codecs?.size === 0) this.#decodeKeys.delete(id)
      },
    })
    this.#unsubscribe = raw.subscribe(
      (address, presenceChanged) => {
        const id = addressId(address)
        if (presenceChanged) this.#presence.changed(id)
        const codecs = this.#decodeKeys.get(id)
        if (codecs) for (const key of codecs) this.#decoded.changed(key)
      },
      () => work.claimRawBatch(),
    )
  }

  dispose(): void {
    this.#unsubscribe()
  }

  bind(scope: Scope, watch: WatchCoverage): BranchStorage {
    const value = <T>(
      descriptor: ValueDescriptor<T> & { readonly whenMissing?: () => T },
    ): Value<T | undefined> => {
      const address = canonicalAddress(descriptor.address)
      if (!watch.coversKey(address))
        throw new Error("Undeclared storage address")
      const node = addressNode(addressId(address), address)
      return new TracedValue(scope, node, () => {
        return this.#has(address)
          ? this.#decode(address, descriptor.codec)
          : descriptor.whenMissing?.()
      })
    }
    return {
      value: value as ControlStorage["value"],
      map: <K, V>(descriptor: MapDescriptor<K, V>) => {
        scope.assertBuilding()
        const prefix = normalizePrefix(descriptor)
        if (!watch.coversPrefix(prefix))
          throw new Error("Undeclared storage prefix")
        const id = addressId({
          childTrie: prefix.childTrie,
          key: prefix.prefix,
        })
        const membership: Dependency = {
          name: `prefix ${id}`,
          input: { kind: "prefix", prefix },
        }
        const address = (key: Hex) => ({ childTrie: prefix.childTrie, key })
        return new Collection<K, V>(scope, {
          membership,
          presenceDependency: (key) =>
            addressNode(addressId(address(key)), address(key)),
          encode: (key) => {
            const encoded = bytes(descriptor.encode(key))
            if (!encoded.startsWith(prefix.prefix))
              throw new Error("Map key is outside its declared prefix")
            return encoded
          },
          key: (encoded) => descriptor.decodeKey(encoded),
          has: (key) => this.#has(address(key)),
          read: (key) => this.#decode(address(key), descriptor.codec),
          ids: () => {
            this.#members.read(id, () => membership)
            return this.#indexed.get(id)?.keys ?? this.raw.scanKeys(prefix)
          },
          subscribe: (listener) => {
            const lease = this.raw.watchPrefix(prefix, listener)
            try {
              for (const key of lease.keys) listener(key, true)
            } catch (error) {
              lease.dispose()
              throw error
            }
            return () => lease.dispose()
          },
        })
      },
    }
  }

  #has(address: StorageAddress): boolean {
    const id = addressId(address)
    this.#presence.read(id, () => addressNode(id, address))
    return this.raw.has(address)
  }

  #decode<T>(address: StorageAddress, codec: Decoder<T>): T {
    const id = addressId(address)
    const key = `${id}|${codec.identity}`
    const result = this.#decoded.read(
      key,
      () => addressNode(id, address),
      () =>
        attempt(() => {
          const raw = this.raw.get(address)
          if (raw === null) throw new Error("Storage row is absent")
          this.work.counters.decodes++
          return codec.decode(raw)
        }),
    )
    // A codec identity must identify the same decoder output type across all scopes.
    return unwrap(result) as T
  }
}

function addressNode(id: string, address: StorageAddress): Dependency {
  return { name: `storage ${id}`, input: { kind: "address", address } }
}

function splitIndex(id: string): [string, string] {
  const separator = id.indexOf(":")
  return [id.slice(0, separator), id.slice(separator + 1)]
}
