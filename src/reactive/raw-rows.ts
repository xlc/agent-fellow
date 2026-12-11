import type { Hex, StorageChange } from "../chain/source.ts"
import type { StoragePrefix } from "../monitor/prefix-index.ts"
import type { StateStore } from "../monitor/state-store.ts"
import type { Scope } from "./scope.ts"

export type RawRowListener = (
  change: StorageChange,
  previous: Uint8Array | null,
) => void

type Visit = (key: Hex, value: Uint8Array, added: boolean) => void

/** Project a prefix from raw before/after bytes without retaining a slot per row. */
export function watchRawRows(
  scope: Scope,
  prefix: StoragePrefix,
  raw: StateStore,
  listeners: Set<RawRowListener>,
  publish: (visitRows: (visit: Visit) => void) => void,
) {
  const { work } = scope
  let initial = true
  const pending: {
    key: Hex
    before: Uint8Array | null
    after: Uint8Array | null
  }[] = []
  const flush = () =>
    publish((visit) => {
      work.projectRaw(() => {
        if (initial) {
          for (const { key, value } of raw.scanPrefix(prefix)) {
            if (value !== null) visit(key, value, true)
          }
        } else {
          for (const { key, before, after } of pending) {
            if (before !== null) visit(key, before, false)
            if (after !== null) visit(key, after, true)
          }
        }
      })
      initial = false
      pending.length = 0
    })
  const notify: RawRowListener = (change, previous) => {
    if (
      change.childTrie !== prefix.childTrie ||
      !change.key.startsWith(prefix.prefix)
    )
      return
    // Author-supplied decoders cannot alter durable raw state or undo bytes.
    pending.push({
      key: change.key,
      before: previous?.slice() ?? null,
      after: change.value?.slice() ?? null,
    })
    work.publish(scope, flush)
  }
  listeners.add(notify)
  scope.own(() => {
    listeners.delete(notify)
    work.cancelPublication(flush)
    pending.length = 0
  })
  work.publish(scope, flush)
}
