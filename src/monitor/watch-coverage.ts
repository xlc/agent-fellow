import type { StorageAddress, WatchPlan } from "../chain/source.ts"
import {
  addressId,
  canonicalAddress,
  normalizePrefix,
  PrefixIndex,
  type StoragePrefix,
} from "./prefix-index.ts"

export class WatchCoverage {
  readonly #keys = new Set<string>()
  readonly #prefixes = new PrefixIndex<true>()
  readonly keys: readonly StorageAddress[]
  readonly prefixes: readonly StoragePrefix[]

  constructor(readonly watch: WatchPlan) {
    this.keys = watch.keys.map(canonicalAddress)
    this.prefixes = [
      ...watch.mainTriePrefixes.map((prefix) => ({ childTrie: null, prefix })),
      ...(watch.childTriePrefixes ?? []),
    ].map(normalizePrefix)
    for (const key of this.keys) this.#keys.add(addressId(key))
    for (const prefix of this.prefixes) this.#prefixes.register(prefix, true)
  }

  get empty(): boolean {
    return this.keys.length === 0 && this.prefixes.length === 0
  }

  coversKey(address: StorageAddress): boolean {
    return (
      this.#keys.has(addressId(address)) ||
      !this.#prefixes.match(address).next().done
    )
  }

  coversPrefix({ childTrie, prefix }: StoragePrefix): boolean {
    return !this.#prefixes.match({ childTrie, key: prefix }).next().done
  }

  covers(other: WatchCoverage): boolean {
    return (
      other.keys.every((key) => this.coversKey(key)) &&
      other.prefixes.every((prefix) => this.coversPrefix(prefix))
    )
  }
}
