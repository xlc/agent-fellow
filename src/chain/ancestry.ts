import { checkSignal } from "./rpc.ts"
import {
  type BlockRef,
  ChainError,
  type HeadSource,
  type Hex,
} from "./source.ts"

/** The pinned tip fixes the branch even if the node's current best changes during a lookup. */
export class TargetAncestry {
  readonly #hashes = new Map<number, Hex>()
  #oldest: BlockRef

  constructor(
    readonly tip: BlockRef,
    private readonly source: Pick<HeadSource, "headerAt">,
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
    return (await this.hashAt(block.number)) === block.hash
  }

  async hashAt(height: number): Promise<Hex | undefined> {
    checkSignal(this.signal)
    if (!Number.isSafeInteger(height) || height < 0)
      throw new RangeError("Invalid block number")
    if (height > this.tip.number) return undefined
    while (!this.#hashes.has(height)) {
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
    return this.#hashes.get(height)
  }
}
