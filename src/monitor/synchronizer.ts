import { checkSignal } from "../chain/rpc.ts"
import {
  type BlockRef,
  ChainError,
  type Hex,
  type StateSource,
} from "../chain/source.ts"
import type { StateRepository } from "../db/state-repository.ts"
import type { ActiveState, Rollback } from "../db/state-types.ts"

/** The pinned tip fixes the branch even if the node's current best changes during a lookup. */
export class TargetAncestry {
  readonly #hashes = new Map<number, Hex>()
  #oldest: BlockRef

  constructor(
    readonly tip: BlockRef,
    private readonly source: Pick<StateSource, "headerAt">,
    private readonly signal: AbortSignal,
  ) {
    this.#oldest = tip
    this.#hashes.set(tip.number, tip.hash)
    if (tip.number > 0) this.#hashes.set(tip.number - 1, tip.parentHash)
  }

  includesKnown(block: Pick<BlockRef, "number" | "hash">) {
    return this.#hashes.get(block.number) === block.hash
  }

  /** Finality may be behind the evaluation target or already ahead of it. */
  async verifyFinality(finalized: BlockRef) {
    const compatible =
      finalized.number > this.tip.number
        ? await new TargetAncestry(
            finalized,
            this.source,
            this.signal,
          ).contains(this.tip)
        : await this.contains(finalized)
    if (!compatible)
      throw new ChainError(
        "incomplete",
        "Finality conflicts with the evaluation target",
      )
  }

  async contains(block: Pick<BlockRef, "number" | "hash">): Promise<boolean> {
    checkSignal(this.signal)
    if (!Number.isSafeInteger(block.number) || block.number < 0)
      throw new RangeError("Invalid block number")
    if (block.number > this.tip.number) return false
    while (!this.#hashes.has(block.number)) {
      const child = this.#oldest
      const parent = await this.source.headerAt(child.parentHash, this.signal)
      checkSignal(this.signal)
      if (
        parent.hash !== child.parentHash ||
        parent.number !== child.number - 1
      )
        throw new ChainError(
          "incomplete",
          "Historical header does not link to its child",
        )
      this.#oldest = parent
      if (parent.number > 0)
        this.#hashes.set(parent.number - 1, parent.parentHash)
    }
    return this.includesKnown(block)
  }
}

export class UnusableRollback extends Error {}

export async function orphanedResults(
  repo: Pick<StateRepository, "iterateRetractableResults">,
  afterHeight: number,
  ancestry: TargetAncestry,
) {
  const ids: string[] = []
  for (const result of repo.iterateRetractableResults(afterHeight)) {
    if (
      !(await ancestry.contains({
        number: result.blockNumber,
        hash: result.blockHash,
      }))
    )
      ids.push(result.id)
  }
  return ids
}

export function rollbackFrom(
  repo: Pick<StateRepository, "findRollback">,
  block: BlockRef,
  boundary: BlockRef,
): Rollback {
  const edge = repo.findRollback(block.hash)
  if (!edge || edge.to.hash !== block.hash || edge.to.number !== block.number)
    throw new UnusableRollback("Missing durable rollback link")
  const from = edge.from.block
  if (
    from.number >= block.number ||
    from.number < boundary.number ||
    (from.number === boundary.number && from.hash !== boundary.hash)
  )
    throw new UnusableRollback("Durable rollback link crosses finality")
  if (
    from.number === block.number - 1
      ? from.hash !== block.parentHash
      : edge.kind === "direct"
  )
    throw new UnusableRollback(
      "Durable rollback link conflicts with its target",
    )
  return edge
}

/** Undo to the newest retained endpoint on the target branch. A net edge is indivisible. */
export async function planRollback(
  repo: Pick<StateRepository, "findRollback" | "iterateRetractableResults">,
  active: ActiveState,
  ancestry: TargetAncestry,
) {
  let anchor = active.best
  const reverse: Rollback[] = []
  while (!(await ancestry.contains(anchor.block))) {
    if (anchor.block.number <= active.finalized.number) {
      throw new ChainError(
        "incomplete",
        "Target does not descend from durable finality",
      )
    }
    const edge = rollbackFrom(repo, anchor.block, active.finalized)
    reverse.push(edge)
    anchor = edge.from
  }

  const orphans = reverse.length
    ? await orphanedResults(repo, anchor.block.number, ancestry)
    : []
  return { anchor, reverse, orphans }
}
