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

  async contains(block: {
    readonly number: number
    readonly hash: Hex
  }): Promise<boolean> {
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
    return this.#hashes.get(block.number) === block.hash
  }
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
    const edge = repo.findRollback(anchor.block.hash)
    if (
      !edge ||
      edge.to.hash !== anchor.block.hash ||
      edge.to.number !== anchor.block.number
    )
      throw new ChainError("unavailable", "Durable rollback path is incomplete")
    const from = edge.from.block
    if (
      from.number >= edge.to.number ||
      from.number < active.finalized.number ||
      (from.number === active.finalized.number &&
        from.hash !== active.finalized.hash)
    ) {
      throw new ChainError(
        "incomplete",
        "Rollback edge crosses the durable boundary",
      )
    }
    reverse.push(edge)
    anchor = edge.from
  }

  const orphans: string[] = []
  if (reverse.length) {
    for (const result of repo.iterateRetractableResults(anchor.block.number)) {
      if (
        !(await ancestry.contains({
          number: result.blockNumber,
          hash: result.blockHash,
        }))
      )
        orphans.push(result.id)
    }
  }
  return { anchor, reverse, orphans }
}
