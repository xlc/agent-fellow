import type { Hex } from "../types.ts"
import type { NativeTransfer } from "./event-evidence.ts"

export type { Hex }

export type StorageAddress = {
  readonly childTrie: Hex | null
  readonly key: Hex
}

export type StorageChange = StorageAddress & {
  readonly value: Uint8Array | null
}

export type WatchPlan = {
  readonly keys: readonly StorageAddress[]
  readonly mainTriePrefixes: readonly Hex[]
  readonly childTriePrefixes?: readonly {
    readonly childTrie: Hex
    readonly prefix: Hex
  }[]
}

export type BlockRef = {
  readonly hash: Hex
  readonly parentHash: Hex
  readonly number: number
  readonly stateRoot: Hex
}

export function sameBlock(left: BlockRef, right: BlockRef): boolean {
  return (
    left.hash === right.hash &&
    left.number === right.number &&
    left.parentHash === right.parentHash &&
    left.stateRoot === right.stateRoot
  )
}

export function isDirectChild(child: BlockRef, parent: BlockRef) {
  return child.number === parent.number + 1 && child.parentHash === parent.hash
}

export type BestHeadEvent = {
  kind: "best"
  block: BlockRef
  observedAt: number
}

export type HeadEvent =
  | BestHeadEvent
  | { kind: "finalized"; block: BlockRef }
  | { kind: "head-gap"; best: BestHeadEvent; finalized: BlockRef }
  | { kind: "storage-gap" }

export type BlockWrites = {
  readonly blockHash: Hex
  /** The scopes for which this batch contains every write, including empty batches. */
  readonly covered: WatchPlan
  readonly changes: readonly StorageChange[]
}

export type SnapshotEvent =
  | { kind: "rows"; rows: readonly StorageChange[] }
  | { kind: "complete"; blockHash: Hex; covered: WatchPlan }

export type RuntimeDescriptor = {
  readonly blockHash: Hex
  readonly codeHash: Hex
  readonly specName: string
  readonly specVersion: number
  readonly metadataHash: Hex
  readonly metadata: Uint8Array
}

export interface PinnedHead {
  readonly block: BlockRef
  readonly signal: AbortSignal
}

export interface PinnedStorage extends PinnedHead {
  // Rows are provisional until the iterator yields its completion event.
  snapshot(watch: WatchPlan): AsyncIterable<SnapshotEvent>
}

export interface PinnedBlock extends PinnedStorage {
  runtime(): Promise<RuntimeDescriptor>
  executionRuntime(): Promise<RuntimeDescriptor | null>
}

export interface HeadSource {
  readonly genesisHash: Hex
  getBestObservation(): BestHeadEvent
  getBestHead(): BlockRef
  getFinalizedHead(): BlockRef
  heads(signal: AbortSignal): AsyncIterable<HeadEvent>
  headerAt(hash: Hex, signal: AbortSignal): Promise<BlockRef>
  withHead<T>(
    hash: Hex,
    signal: AbortSignal,
    work: (head: PinnedHead) => Promise<T>,
  ): Promise<T>
  close(): void
}

export interface StateSource extends Omit<HeadSource, "withHead"> {
  finalizedHashAt(
    height: number,
    boundary: BlockRef,
    signal: AbortSignal,
  ): Promise<Hex>
  nativeTransfers(
    block: BlockRef,
    signal: AbortSignal,
  ): Promise<NativeTransfer[]>
  writesAt(
    hash: Hex,
    watch: WatchPlan,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<BlockWrites>
  /** Keep a selected head available until its buffered work runs or is discarded. */
  retainBlock(hash: Hex): () => void
  withBlock<T>(
    hash: Hex,
    signal: AbortSignal,
    work: (block: PinnedBlock) => Promise<T>,
  ): Promise<T>
}

type ChainErrorKind =
  | "genesis-mismatch"
  | "session-lost"
  | "unavailable"
  | "unsupported"
  | "incomplete"
  | "deadline"
  | "cancelled"

export class ChainError extends Error {
  constructor(
    readonly kind: ChainErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = "ChainError"
  }
}
