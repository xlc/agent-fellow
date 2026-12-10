import { checkSignal } from "../chain/rpc.ts"
import {
  ChainError,
  type PinnedBlock,
  type StorageAddress,
  type StorageChange,
  type WatchPlan,
} from "../chain/source.ts"
import { WatchCoverage } from "../reactive/storage.ts"
import { addressId } from "./prefix-index.ts"
import type { StateStore } from "./state-store.ts"

/** Consumers stage these batches. Full coverage is established only after normal exhaustion. */
export async function* readSnapshot(
  block: PinnedBlock,
  watch: WatchPlan,
): AsyncGenerator<readonly StorageChange[]> {
  const required = new WatchCoverage(watch)
  let complete = false
  for await (const event of block.snapshot(watch)) {
    checkSignal(block.signal)
    if (complete)
      throw new ChainError("incomplete", "Snapshot continued after completion")
    if (event.kind === "complete") {
      if (
        event.blockHash !== block.block.hash ||
        !new WatchCoverage(event.covered).covers(required)
      ) {
        throw new ChainError(
          "incomplete",
          "Snapshot did not cover the pinned target",
        )
      }
      complete = true
    } else {
      for (const row of event.rows) {
        if (!required.coversKey(row))
          throw new ChainError(
            "incomplete",
            "Snapshot row is outside the declared watch",
          )
      }
      yield event.rows
    }
  }
  checkSignal(block.signal)
  if (!complete)
    throw new ChainError("incomplete", "Snapshot ended before completion")
}

/** Compare a pinned snapshot with this checkpoint without mutating the store while awaiting reads. */
export async function reconcileSnapshot(
  block: PinnedBlock,
  watch: WatchPlan,
  raw: StateStore,
): Promise<StorageChange[]> {
  const covered = new WatchCoverage(watch)
  const seen = new Set<string>()
  const changes: StorageChange[] = []
  for await (const rows of readSnapshot(block, watch)) {
    for (const row of rows) {
      const id = addressId(row)
      if (seen.has(id))
        throw new ChainError("incomplete", "Duplicate snapshot address")
      seen.add(id)
      if (!raw.matches(row)) changes.push(row)
    }
  }
  function missing(address: StorageAddress) {
    const id = addressId(address)
    if (seen.has(id)) return
    seen.add(id)
    if (raw.has(address)) changes.push({ ...address, value: null })
  }
  for (const key of covered.keys) missing(key)
  for (const prefix of covered.prefixes) {
    for (const key of raw.scanKeys(prefix))
      missing({ childTrie: prefix.childTrie, key })
  }
  return changes
}
