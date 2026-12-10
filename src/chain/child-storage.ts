import type { Hex } from "./source.ts"

// Child storage is committed via root keys in the main trie.
export const CHILD_STORAGE_PREFIX = "0x3a6368696c645f73746f726167653a"

export function childStorageKey(childId: Hex): Hex {
  return `${CHILD_STORAGE_PREFIX}64656661756c743a${childId.slice(2)}`
}
