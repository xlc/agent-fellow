import type { AccountBalanceChanges } from "../chain/account-balances.ts"
import {
  type BlockRef,
  isDirectChild,
  type RuntimeDescriptor,
  type StorageChange,
  type WatchPlan,
} from "../chain/source.ts"
import type { ResultFrame } from "../core/protocol.ts"
import type { BalancePolicy } from "../statistics/outliers.ts"
import type { Hex, JsonValue } from "../types.ts"
import type { EventBranch } from "./event-history.ts"

export type RuntimeIdentity = `${Hex}:${Hex}`

export function runtimeIdentity(
  runtime: Pick<RuntimeDescriptor, "codeHash" | "metadataHash">,
): RuntimeIdentity {
  return `${runtime.codeHash}:${runtime.metadataHash}`
}

export type HeadContext = {
  readonly block: BlockRef
  readonly watch: WatchPlan
  readonly runtimes: readonly RuntimeIdentity[]
  readonly balanceLayout?: Hex
}

export type ActiveState = {
  readonly generation: string
  readonly best: HeadContext
  readonly finalized: BlockRef
}

export type MonitorCheckpoint = {
  readonly genesis: Hex
  readonly sequence: number
  readonly active: ActiveState | null
}

export type MonitorPosition = {
  readonly sequence: number
  readonly block: Pick<BlockRef, "hash" | "number">
}

export function canResumeMonitor(
  position: MonitorPosition | undefined,
  receipt: MonitorPosition,
) {
  if (!position) return false
  if (position.sequence !== receipt.sequence)
    return position.sequence > receipt.sequence
  return (
    position.block.hash === receipt.block.hash &&
    position.block.number === receipt.block.number
  )
}

export type MigrationObservation = {
  readonly id: string
  readonly observation: { readonly state: JsonValue }
}

export type ObservationChange =
  | MigrationObservation
  | { readonly id: string; readonly observation: null }

type RollbackLink = {
  readonly kind: "direct" | "net"
  readonly from: HeadContext
  readonly to: BlockRef
  readonly observations: readonly ObservationChange[]
}

/** A net link can skip heights only when the target has an intermediate parent. */
export function matchesRollbackParent(edge: RollbackLink) {
  const from = edge.from.block
  const target = edge.to
  if (isDirectChild(target, from)) return true
  return (
    edge.kind === "net" &&
    target.number > from.number + 1 &&
    target.parentHash !== from.hash
  )
}

export type Rollback = RollbackLink & { readonly undo: Iterable<StorageChange> }
export type StagedRollback = RollbackLink & {
  readonly undo: readonly StorageChange[]
}

export type SyncEvent = {
  readonly reason: string
  readonly from: BlockRef
  readonly to: BlockRef
}

export type StagedResult = Pick<
  ResultFrame,
  "checkId" | "revision" | "runtime" | "branch" | "outcome" | "observedAt"
>

export type Evaluation = {
  readonly expected: MonitorCheckpoint
  readonly best: HeadContext
  readonly finalized: BlockRef
  readonly changes: readonly StorageChange[]
  readonly metadata?: readonly RuntimeDescriptor[]
  readonly results: readonly StagedResult[]
  /** IDs above expected finality that verified target ancestry proves were orphaned. */
  readonly orphans?: readonly string[]
  readonly syncEvent?: SyncEvent
  readonly eventBranches?: readonly EventBranch[]
  readonly scanEvents?: boolean
  readonly outlierSettings?: BalancePolicy | null
  readonly balanceChanges?: AccountBalanceChanges
}

export type TransitionCommit = Evaluation & {
  /** Anchor retained on the old path, or a verified new finalized baseline. */
  readonly anchor: BlockRef
  readonly path: readonly StagedRollback[]
  readonly observations?: readonly ObservationChange[]
}

export type GenerationActivation = Evaluation & {
  readonly generation: string
  readonly path: readonly StagedRollback[]
  /** Complete observations for the incoming snapshot. */
  readonly observations: readonly MigrationObservation[]
}
