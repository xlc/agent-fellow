import { checkSignal } from "../chain/rpc.ts"
import type {
  BlockWrites,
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

function missingScopes(
  target: WatchCoverage,
  available: readonly WatchCoverage[],
): WatchPlan {
  const keys = target.keys.filter(
    (key) => !available.every((plan) => plan.coversKey(key)),
  )
  const prefixes = target.prefixes.filter(
    (prefix) => !available.every((plan) => plan.coversPrefix(prefix)),
  )
  return {
    keys,
    mainTriePrefixes: prefixes
      .filter((p) => p.childTrie === null)
      .map((p) => p.prefix),
    childTriePrefixes: prefixes.flatMap(({ childTrie, prefix }) =>
      childTrie === null ? [] : [{ childTrie, prefix }],
    ),
  }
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
  let writes: BlockWrites | undefined
  if (
    !feedGap &&
    block.block.parentHash === previous.block.hash &&
    block.block.number === previous.block.number + 1
  ) {
    writes = await source.writesAt(
      block.block.hash,
      watch,
      waitMs,
      block.signal,
    )
    checkSignal(block.signal)
  }

  let read = watch
  let changes: StorageChange[] = []
  if (writes?.blockHash === block.block.hash) {
    const covered = new WatchCoverage(writes.covered)
    const uncovered = missingScopes(target, [covered])
    if (
      !uncovered.keys.some((key) => key.childTrie === null) &&
      !uncovered.mainTriePrefixes.length
    ) {
      read = missingScopes(target, [parent, covered])
      const reading = new WatchCoverage(read)
      for (const change of writes.changes) {
        const row = { ...canonicalAddress(change), value: change.value }
        if (
          target.coversKey(row) &&
          !reading.coversKey(row) &&
          !raw.matches(row)
        ) {
          changes.push({
            ...row,
            value: row.value === null ? null : Uint8Array.from(row.value),
          })
        }
      }
    }
  }
  if (
    read.keys.length ||
    read.mainTriePrefixes.length ||
    read.childTriePrefixes?.length
  ) {
    changes = changes.concat(await reconcileSnapshot(block, read, raw))
  }
  checkSignal(block.signal)
  return changes.concat(droppedRows(parent, target, raw))
}
