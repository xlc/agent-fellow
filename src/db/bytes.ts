import type { StorageAddress, StorageChange } from "../chain/source.ts"
import type { Hex } from "../types.ts"

export function asBytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected a SQLite BLOB")
  return value
}

function hexToBytes(value: Hex): Uint8Array {
  if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) {
    throw new Error("Invalid storage address hex")
  }
  return Buffer.from(value.slice(2), "hex")
}

function blobToHex(value: unknown): Hex {
  const bytes = asBytes(value)
  return `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`
}

export function encodeAddress({ childTrie, key }: StorageAddress) {
  const trie = childTrie === null ? new Uint8Array(0) : hexToBytes(childTrie)
  if (childTrie !== null && trie.length === 0) {
    throw new Error("Empty child trie identifier")
  }
  return [trie, hexToBytes(key)] as const
}

export function decodeStorage(row: {
  trie: unknown
  key: unknown
  value: unknown
}): StorageChange {
  return {
    childTrie: asBytes(row.trie).length === 0 ? null : blobToHex(row.trie),
    key: blobToHex(row.key),
    value: row.value === null ? null : asBytes(row.value),
  }
}
