import { checkSignal } from "../chain/rpc.ts"
import {
  ChainError,
  type PinnedBlock,
  type StorageAddress,
  type StorageChange,
  type WatchPlan,
} from "../chain/source.ts"
import type { StateRepository } from "../db/state-repository.ts"
import { addressId, canonicalAddress } from "./prefix-index.ts"
import type { StateStore } from "./state-store.ts"
import { WatchCoverage } from "./watch-coverage.ts"

/** Consumers stage these batches. Full coverage is established only after normal exhaustion. */
async function* readSnapshot(
  block: PinnedBlock,
  required: WatchCoverage,
): AsyncGenerator<readonly StorageChange[]> {
  let complete = false
  for await (const event of block.snapshot(required.watch)) {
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
      yield event.rows.map((row) => {
        const address = canonicalAddress(row)
        if (!required.coversKey(address))
          throw new ChainError(
            "incomplete",
            "Snapshot row is outside the declared watch",
          )
        return { ...address, value: row.value }
      })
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
  for await (const rows of readSnapshot(block, covered)) {
    for (const row of rows) {
      const id = addressId(row)
      if (seen.has(id))
        throw new ChainError("incomplete", "Duplicate snapshot address")
      seen.add(id)
      if (!raw.matches(row))
        changes.push({
          ...row,
          value: row.value === null ? null : Uint8Array.from(row.value),
        })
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

/** Leave the complete generation inactive until evaluation and rollback preparation finish. */
export async function downloadGeneration(
  repo: StateRepository,
  block: PinnedBlock,
  watch: WatchPlan,
  batchSize: number,
) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new RangeError("Invalid snapshot batch size")
  checkSignal(block.signal)
  const generation = repo.beginGeneration(block.block)
  try {
    for await (const rows of readSnapshot(block, new WatchCoverage(watch))) {
      for (let i = 0; i < rows.length; i += batchSize) {
        repo.writeSnapshotBatch(generation, rows.slice(i, i + batchSize))
      }
    }
    checkSignal(block.signal)
    repo.completeGeneration(generation, block.block.hash)
    return generation
  } catch (error) {
    repo.abandonGeneration(generation)
    throw error
  }
}
