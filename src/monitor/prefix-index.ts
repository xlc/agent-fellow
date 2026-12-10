import { bytes } from "../chain/rpc.ts"
import type { Hex, StorageAddress } from "../chain/source.ts"

export type StoragePrefix = {
  readonly childTrie: Hex | null
  readonly prefix: Hex
}

export function canonicalAddress({
  childTrie,
  key,
}: StorageAddress): StorageAddress {
  const trie = childTrie === null ? null : bytes(childTrie)
  if (trie === "0x") throw new Error("Empty child trie identifier")
  return { childTrie: trie, key: bytes(key) }
}

export function addressId({ childTrie, key }: StorageAddress): string {
  return `${childTrie ?? ""}:${key}`
}

export function normalizePrefix(scope: StoragePrefix): StoragePrefix {
  const { childTrie, key } = canonicalAddress({
    childTrie: scope.childTrie,
    key: scope.prefix,
  })
  return { childTrie, prefix: key }
}

export class PrefixIndex<T> {
  readonly #tries = new Map<Hex | null, Map<number, Map<Hex, T>>>()
  size = 0

  get({ childTrie, prefix }: StoragePrefix): T | undefined {
    return this.#tries.get(childTrie)?.get(prefix.length)?.get(prefix)
  }

  register({ childTrie, prefix }: StoragePrefix, value: T): void {
    let lengths = this.#tries.get(childTrie)
    if (!lengths) {
      lengths = new Map()
      this.#tries.set(childTrie, lengths)
    }
    let prefixes = lengths.get(prefix.length)
    if (!prefixes) {
      prefixes = new Map()
      lengths.set(prefix.length, prefixes)
    }
    if (!prefixes.has(prefix)) this.size++
    prefixes.set(prefix, value)
  }

  unregister({ childTrie, prefix }: StoragePrefix): void {
    const lengths = this.#tries.get(childTrie)
    const prefixes = lengths?.get(prefix.length)
    if (!prefixes?.delete(prefix)) return
    this.size--
    if (prefixes.size === 0) lengths?.delete(prefix.length)
    if (lengths?.size === 0) this.#tries.delete(childTrie)
  }

  *match({ childTrie, key }: StorageAddress): Generator<T, void> {
    const lengths = this.#tries.get(childTrie)
    if (!lengths) return
    for (const [length, prefixes] of lengths) {
      if (length > key.length) continue
      const prefix = key.slice(0, length) as Hex
      const match = prefixes.get(prefix)
      if (match !== undefined) yield match
    }
  }
}
