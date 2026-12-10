import { checkSignal } from "../chain/rpc.ts"
import type {
  Hex,
  PinnedBlock,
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

/** A missing main-trie scope invalidates the feed for this target. */
function pinnedReads(
  target: WatchCoverage,
  parent: WatchCoverage,
  covered: WatchCoverage,
) {
  const keys: StorageAddress[] = []
  const mainTriePrefixes: Hex[] = []
  const childTriePrefixes: { childTrie: Hex; prefix: Hex }[] = []
  for (const key of target.keys) {
    const supplied = covered.coversKey(key)
    if (!supplied && key.childTrie === null) return target.watch
    if (!supplied || !parent.coversKey(key)) keys.push(key)
  }
  for (const scope of target.prefixes) {
    const supplied = covered.coversPrefix(scope)
    if (!supplied && scope.childTrie === null) return target.watch
    if (supplied && parent.coversPrefix(scope)) continue
    if (scope.childTrie === null) mainTriePrefixes.push(scope.prefix)
    else
      childTriePrefixes.push({
        childTrie: scope.childTrie,
        prefix: scope.prefix,
      })
  }
  return { keys, mainTriePrefixes, childTriePrefixes }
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

/** Stage the target against the exact state of the previous checkpoint. */
export async function prepareStorage(
  source: Pick<StateSource, "writesAt">,
  block: PinnedBlock,
  previous: HeadContext,
  watch: WatchPlan,
  raw: StateStore,
  waitMs: number,
  feedGap = false,
): Promise<StorageChange[]> {
  checkSignal(block.signal)
  const parent = new WatchCoverage(previous.watch)
  const target = new WatchCoverage(watch)
  if (!target.keys.length && !target.prefixes.length)
    return droppedRows(parent, target, raw)
  let read = watch
  const changes: StorageChange[] = []
  const directChild =
    block.block.parentHash === previous.block.hash &&
    block.block.number === previous.block.number + 1
  if (directChild && !feedGap) {
    const writes = await source.writesAt(
      block.block.hash,
      watch,
      waitMs,
      block.signal,
    )
    checkSignal(block.signal)
    if (writes.blockHash === block.block.hash) {
      read = pinnedReads(target, parent, new WatchCoverage(writes.covered))
      const reading = new WatchCoverage(read)
      for (const change of writes.changes) {
        const address = canonicalAddress(change)
        if (target.coversKey(address) && !reading.coversKey(address))
          raw.stageChange(changes, change)
      }
    }
  }
  if (
    read.keys.length ||
    read.mainTriePrefixes.length ||
    read.childTriePrefixes?.length
  ) {
    for (const row of await reconcileSnapshot(block, read, raw))
      changes.push(row)
  }
  checkSignal(block.signal)
  return changes.concat(droppedRows(parent, target, raw))
}
