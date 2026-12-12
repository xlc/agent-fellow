import { bytes } from "../chain/rpc.ts"
import type { Hex, StorageAddress } from "../chain/source.ts"
import {
  addressId,
  canonicalAddress,
  normalizePrefix,
  type StoragePrefix,
} from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import type { WatchCoverage } from "../monitor/watch-coverage.ts"
import { AtomTable } from "./atoms.ts"
import { Collection, type ReactiveMap } from "./collection.ts"
import {
  type Attempt,
  attempt,
  TracedValue,
  unwrap,
  type Value,
} from "./computed.ts"
import { type Contribution, type GroupSums, groupSums } from "./group-sums.ts"
import type { Dependency } from "./provenance.ts"
import type { RawRowListener } from "./raw-rows.ts"
import type { Scope, WorkQueue } from "./scope.ts"
import { sumValues } from "./sum-values.ts"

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

export interface ControlStorage {
  value<T>(
    descriptor: ValueDescriptor<T> & { readonly whenMissing: () => T },
  ): Value<T>
  value<T>(descriptor: ValueDescriptor<T>): Value<T | undefined>
}

export interface BranchStorage extends ControlStorage {
  sumValues(
    name: string,
    prefix: StoragePrefix,
    decode: (bytes: Uint8Array, key: Hex) => bigint,
  ): Value<bigint>
  groupSums<K, V, Group extends string>(
    name: string,
    descriptor: Omit<MapDescriptor<K, V>, "encode">,
    project: (value: V, key: K) => Contribution<Group> | null,
  ): GroupSums<Group>
  map<K, V>(descriptor: MapDescriptor<K, V>): ReactiveMap<K, V>
}

export class StorageViews {
  readonly #presence: AtomTable<string>
  readonly #decoded = new Map<string, AtomTable<string, Attempt<unknown>>>()
  readonly #members: AtomTable<string>
  readonly #rawRows = new Set<RawRowListener>()
  readonly #unsubscribe: () => void

  constructor(
    private readonly raw: StateStore,
    private readonly work: WorkQueue,
  ) {
    this.#presence = new AtomTable(work)
    this.#members = new AtomTable(work)
    this.#unsubscribe = raw.subscribe(
      (address, previous) => {
        const id = addressId(address)
        if ((previous === null) !== (address.value === null))
          this.#presence.changed(id)
        this.#decoded.get(id)?.changedAll()
        for (const notify of this.#rawRows) notify(address, previous)
      },
      () => work.claimRawBatch(),
    )
  }

  dispose(): void {
    this.#unsubscribe()
  }

  bind(scope: Scope, watch: WatchCoverage): BranchStorage {
    const views = this
    function value<T>(
      descriptor: ValueDescriptor<T> & { readonly whenMissing: () => T },
    ): Value<T>
    function value<T>(descriptor: ValueDescriptor<T>): Value<T | undefined>
    function value<T>(
      descriptor: ValueDescriptor<T> & { readonly whenMissing?: () => T },
    ): Value<T | undefined> {
      const address = canonicalAddress(descriptor.address)
      if (!watch.coversKey(address))
        throw new Error("Undeclared storage address")
      const node = addressNode(addressId(address), address)
      return new TracedValue(scope, node, () =>
        views.#has(address)
          ? views.#decode(address, descriptor.codec)
          : descriptor.whenMissing?.(),
      )
    }
    function coveredPrefix(descriptor: StoragePrefix) {
      scope.assertBuilding()
      const prefix = normalizePrefix(descriptor)
      if (!watch.coversPrefix(prefix))
        throw new Error("Undeclared storage prefix")
      return prefix
    }
    return {
      value,
      sumValues: (name, target, decode) =>
        sumValues(
          scope,
          name,
          coveredPrefix(target),
          decode,
          this.raw,
          this.#rawRows,
        ),
      groupSums: (name, descriptor, project) =>
        groupSums(
          scope,
          name,
          coveredPrefix(descriptor),
          (key, value) =>
            project(descriptor.codec.decode(value), descriptor.decodeKey(key)),
          this.raw,
          this.#rawRows,
        ),
      map: <K, V>(descriptor: MapDescriptor<K, V>) => {
        const prefix = coveredPrefix(descriptor)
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
            this.#members.observe(
              id,
              () => membership,
              () => {
                const lease = this.raw.watchPrefix(prefix, () =>
                  this.#members.changed(id),
                )
                return lease.dispose
              },
            )
            return this.raw.scanKeys(prefix)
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
    this.#presence.observe(id, () => addressNode(id, address))
    return this.raw.has(address)
  }

  #decode<T>(address: StorageAddress, codec: Decoder<T>): T {
    const id = addressId(address)
    const codecs = this.#decoded.get(id) ?? this.#createDecodeGroup(id)
    const result = codecs.read(
      codec.identity,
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

  #createDecodeGroup(id: string): AtomTable<string, Attempt<unknown>> {
    const group = new AtomTable<string, Attempt<unknown>>(
      this.work,
      (size, delta) => {
        this.work.counters.decodedViews += delta
        if (size === 0) this.#decoded.delete(id)
        else if (delta === 1) this.#decoded.set(id, group)
      },
    )
    return group
  }
}

function addressNode(id: string, address: StorageAddress): Dependency {
  return { name: `storage ${id}`, input: { kind: "address", address } }
}
