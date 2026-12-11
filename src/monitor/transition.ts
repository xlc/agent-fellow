import { checkSignal } from "../chain/rpc.ts"
import type {
  Hex,
  PinnedStorage,
  StateSource,
  StorageAddress,
  StorageChange,
  WatchPlan,
} from "../chain/source.ts"
import type { HeadContext } from "../db/state-types.ts"
import { addressId, canonicalAddress } from "./prefix-index.ts"
import { reconcileSnapshot } from "./snapshot.ts"
import type { StateStore } from "./state-store.ts"
import { WatchCoverage } from "./watch-coverage.ts"

/** Read new scopes. When using a feed, missing main-trie coverage requires a full snapshot. */
function pinnedReads(
  target: WatchCoverage,
  parent: WatchCoverage,
  feed?: WatchCoverage,
) {
  const keys: StorageAddress[] = []
  const mainTriePrefixes: Hex[] = []
  const childTriePrefixes: { childTrie: Hex; prefix: Hex }[] = []
  for (const key of target.keys) {
    const supplied = feed?.coversKey(key) ?? true
    if (!supplied && key.childTrie === null) return target
    if (!supplied || !parent.coversKey(key)) keys.push(key)
  }
  for (const scope of target.prefixes) {
    const supplied = feed?.coversPrefix(scope) ?? true
    if (!supplied && scope.childTrie === null) return target
    if (supplied && parent.coversPrefix(scope)) continue
    if (scope.childTrie === null) mainTriePrefixes.push(scope.prefix)
    else
      childTriePrefixes.push({
        childTrie: scope.childTrie,
        prefix: scope.prefix,
      })
  }
  return new WatchCoverage({ keys, mainTriePrefixes, childTriePrefixes })
}

function droppedRows(
  previous: WatchCoverage,
  target: WatchCoverage,
  raw: StateStore,
): StorageChange[] {
  const removed = new Map<string, StorageChange>()
  const drop = (address: StorageAddress) => {
    if (!target.coversKey(address) && raw.has(address))
      removed.set(addressId(address), { ...address, value: null })
  }
  for (const address of previous.keys) drop(address)
  for (const prefix of previous.prefixes) {
    if (target.coversPrefix(prefix)) continue
    for (const key of raw.scanKeys(prefix))
      drop({ key, childTrie: prefix.childTrie })
  }
  return [...removed.values()]
}

/** The cache already contains the previous watch at this exact block. */
export async function prepareWatchRefresh(
  block: PinnedStorage,
  previous: WatchPlan,
  watch: WatchPlan,
  raw: StateStore,
) {
  checkSignal(block.signal)
  const parent = new WatchCoverage(previous)
  const target = new WatchCoverage(watch)
  const read = pinnedReads(target, parent)
  const added = read.empty ? [] : await reconcileSnapshot(block, read, raw)
  return added.concat(droppedRows(parent, target, raw))
}

/** Stage against the previous checkpoint. A null feed wait requests pinned reads only. */
export async function prepareStorage(
  source: Pick<StateSource, "writesAt">,
  block: PinnedStorage,
  previous: HeadContext,
  watch: WatchPlan,
  raw: StateStore,
  feedWaitMs: number | null,
): Promise<StorageChange[]> {
  checkSignal(block.signal)
  const parent = new WatchCoverage(previous.watch)
  const target = new WatchCoverage(watch)
  if (target.empty) return droppedRows(parent, target, raw)
  let read = target
  const changes: StorageChange[] = []
  const directChild =
    block.block.parentHash === previous.block.hash &&
    block.block.number === previous.block.number + 1
  if (directChild && feedWaitMs !== null) {
    const writes = await source.writesAt(
      block.block.hash,
      watch,
      feedWaitMs,
      block.signal,
    )
    checkSignal(block.signal)
    if (writes.blockHash === block.block.hash) {
      read = pinnedReads(target, parent, new WatchCoverage(writes.covered))
      for (const change of writes.changes) {
        const address = canonicalAddress(change)
        if (target.coversKey(address) && !read.coversKey(address))
          raw.stageChange(changes, change)
      }
    }
  }
  if (!read.empty) {
    for (const row of await reconcileSnapshot(block, read, raw))
      changes.push(row)
  }
  checkSignal(block.signal)
  return changes.concat(droppedRows(parent, target, raw))
}
