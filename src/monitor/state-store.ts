import {
  ChainError,
  type Hex,
  type StorageAddress,
  type StorageChange,
} from "../chain/source.ts"
import {
  addressId,
  canonicalAddress,
  normalizePrefix,
  PrefixIndex,
  type StoragePrefix,
} from "./prefix-index.ts"

type MemberListener = (key: Hex, present: boolean) => void
type PrefixMembers = { keys: Set<Hex>; listeners: Set<MemberListener> }
type ChangeListener = (
  change: StorageChange,
  previous: Uint8Array | null,
) => void

export type StateDelta = {
  readonly changes: readonly StorageChange[]
  readonly undo: readonly StorageChange[]
}

export class StateStore {
  readonly #rows = new Map<Hex | null, Map<Hex, Uint8Array>>()
  readonly #prefixes = new PrefixIndex<PrefixMembers>()
  #writer:
    | { readonly notify: ChangeListener; readonly guard: () => void }
    | undefined
  reads = 0
  prefixScans = 0
  prefixMembershipEdits = 0

  constructor(rows: Iterable<StorageChange> = []) {
    for (const row of rows) this.#write(canonicalAddress(row), copy(row.value))
  }

  /** A fresh snapshot has no readers until every batch is validated. */
  static async fromSnapshot(
    batches: AsyncIterable<readonly StorageChange[]>,
  ): Promise<StateStore> {
    const state = new StateStore()
    const missing = new Map<Hex | null, Set<Hex>>()
    for await (const rows of batches) {
      for (const row of rows) {
        const address = canonicalAddress(row)
        let absent = missing.get(address.childTrie)
        if (absent?.has(address.key) || state.#read(address) !== undefined)
          throw new ChainError("incomplete", "Duplicate snapshot address")
        if (row.value !== null) {
          state.#write(address, copy(row.value))
          continue
        }
        if (!absent) {
          absent = new Set()
          missing.set(address.childTrie, absent)
        }
        absent.add(address.key)
      }
    }
    return state
  }

  get prefixCount(): number {
    return this.#prefixes.size
  }

  get(address: StorageAddress): Uint8Array | null {
    this.reads++
    return this.#read(canonicalAddress(address))?.slice() ?? null
  }

  stageChange(changes: StorageChange[], change: StorageChange): void {
    const address = canonicalAddress(change)
    if (!equalBytes(this.#read(address), change.value))
      changes.push({ ...address, value: copy(change.value) })
  }

  has(address: StorageAddress): boolean {
    return this.#read(canonicalAddress(address)) !== undefined
  }

  *scanPrefix(scope: StoragePrefix): Iterable<StorageChange> {
    const prefix = normalizePrefix(scope)
    for (const key of this.scanKeys(prefix)) {
      const address = { childTrie: prefix.childTrie, key }
      const value = this.get(address)
      if (value !== null) yield { ...address, value }
    }
  }

  *scanKeys(scope: StoragePrefix): Iterable<Hex> {
    const prefix = normalizePrefix(scope)
    const indexed = this.#prefixes.get(prefix)
    if (indexed) {
      yield* indexed.keys
      return
    }
    this.prefixScans++
    const rows = this.#rows.get(prefix.childTrie)
    if (!rows) return
    for (const key of rows.keys()) if (key.startsWith(prefix.prefix)) yield key
  }

  watchPrefix(
    scope: StoragePrefix,
    listener: MemberListener,
  ): {
    readonly keys: ReadonlySet<Hex>
    dispose(): void
  } {
    const prefix = normalizePrefix(scope)
    const entry = this.#prefixes.get(prefix) ?? {
      keys: new Set(this.scanKeys(prefix)),
      listeners: new Set<MemberListener>(),
    }
    this.#prefixes.register(prefix, entry)
    const notify: MemberListener = (key, present) => listener(key, present)
    entry.listeners.add(notify)
    return {
      keys: entry.keys,
      dispose: () => {
        if (entry.listeners.delete(notify) && entry.listeners.size === 0) {
          this.#prefixes.unregister(prefix)
        }
      },
    }
  }

  subscribe(listener: ChangeListener, writerGuard: () => void): () => void {
    if (this.#writer)
      throw new Error("The state store already has a reactive writer")
    const writer = { notify: listener, guard: writerGuard }
    this.#writer = writer
    return () => {
      if (this.#writer === writer) this.#writer = undefined
    }
  }

  /** Apply one visible batch. Fork lineage is staged separately by the monitor. */
  applyTransition(input: Iterable<StorageChange>): StateDelta {
    this.#writer?.guard()
    const final = new Map<string, StorageChange>()
    for (const change of input) {
      const address = canonicalAddress(change)
      final.set(addressId(address), { ...address, value: copy(change.value) })
    }
    const changes: StorageChange[] = []
    const undo: StorageChange[] = []
    for (const { childTrie, key, value } of final.values()) {
      const address = { childTrie, key }
      const previous = this.#read(address)
      if (equalBytes(previous, value)) continue
      undo.push({ ...address, value: previous?.slice() ?? null })
      changes.push({ ...address, value: copy(value) })
      this.#write(address, value)
    }
    for (const [index, address] of changes.entries()) {
      const previous = undo[index]?.value ?? null
      const present = address.value !== null
      if (present !== (previous !== null)) {
        for (const entry of this.#prefixes.match(address)) {
          this.prefixMembershipEdits++
          if (present) entry.keys.add(address.key)
          else entry.keys.delete(address.key)
          for (const notify of entry.listeners) notify(address.key, present)
        }
      }
      this.#writer?.notify(address, previous)
    }
    return { changes, undo }
  }

  #read({ childTrie, key }: StorageAddress): Uint8Array | undefined {
    return this.#rows.get(childTrie)?.get(key)
  }

  #write({ childTrie, key }: StorageAddress, value: Uint8Array | null): void {
    let rows = this.#rows.get(childTrie)
    if (value === null) {
      rows?.delete(key)
      if (rows?.size === 0) this.#rows.delete(childTrie)
      return
    }
    if (!rows) {
      rows = new Map()
      this.#rows.set(childTrie, rows)
    }
    rows.set(key, value)
  }
}

function equalBytes(
  previous: Uint8Array | undefined,
  next: Uint8Array | null,
): boolean {
  if (next === null) return previous === undefined
  return (
    previous?.length === next.length &&
    previous.every((byte, index) => byte === next[index])
  )
}

function copy(value: Uint8Array | null): Uint8Array | null {
  return value === null ? null : Uint8Array.from(value)
}
