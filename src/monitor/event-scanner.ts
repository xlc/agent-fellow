import { TargetAncestry } from "../chain/ancestry.ts"
import { rpcDeadline } from "../chain/rpc.ts"
import { type BlockRef, ChainError, type StateSource } from "../chain/source.ts"
import type { EventScan } from "../db/event-history.ts"
import type { StateRepository } from "../db/state-repository.ts"
import { monitorLimits } from "./limits.ts"

export class EventScanner {
  #nextHeight?: number

  constructor(
    private readonly repo: StateRepository,
    private readonly source: StateSource,
    private readonly minimum: string,
  ) {}

  async scan(caller: AbortSignal) {
    const expected = this.repo.readCheckpoint()
    const progress = this.repo.events.progress()
    if (!expected.active || !progress?.active) return
    const {
      best: { block: best },
      finalized,
    } = expected.active
    const first = progress.through + 1
    if (best.hash !== this.source.getBestHead().hash) return

    const signal = rpcDeadline(monitorLimits.eventReadMs, caller)
    const now = Date.now()
    const due = (hash: BlockRef["hash"]) => {
      const row = this.repo.events.read(hash)
      return !row || (row.retryAt !== null && row.retryAt <= now)
    }
    const recordGap = (height: number, error: unknown) =>
      this.repo.recordEventGap(
        expected,
        height,
        error instanceof ChainError ? error.kind : "incomplete",
        now + monitorLimits.eventRetryMs,
      )
    let target: Pick<BlockRef, "hash" | "number"> | undefined
    if (first <= best.number && due(best.hash)) target = best
    else {
      const height = this.repo.events.dueGap(now)?.height ?? first
      try {
        if (height <= finalized.number) {
          const hash = await this.source.finalizedHashAt(
            height,
            finalized,
            signal,
          )
          if (due(hash)) target = { hash, number: height }
        } else target = await this.provisional(best, first, due, signal)
      } catch (error) {
        if (caller.aborted) return
        if (!(error instanceof ChainError)) throw error
        if (height <= finalized.number) return recordGap(height, error)
        return
      }
    }
    if (!target || caller.aborted) return

    const scan: EventScan = {
      hash: target.hash,
      height: target.number,
      branch: target.number <= finalized.number ? "finalized" : "selected",
      minimum: this.minimum,
      live: target.number >= first && target.hash === best.hash,
      matches: [],
      error: null,
      retryAt: null,
    }
    try {
      const block =
        target.hash === best.hash
          ? best
          : await this.source.headerAt(target.hash, signal)
      if (block.hash !== target.hash || block.number !== target.number)
        throw new ChainError(
          "incomplete",
          "Event scan header does not match its height",
        )
      const transfers = await this.source.nativeTransfers(block, signal)
      signal.throwIfAborted()
      const minimum = BigInt(this.minimum)
      scan.matches = transfers.filter(({ amount }) => BigInt(amount) >= minimum)
    } catch (error) {
      if (caller.aborted) return
      if (scan.branch === "finalized" && target.number <= first)
        return recordGap(target.number, error)
      scan.live = false
      scan.error = error instanceof ChainError ? error.kind : "incomplete"
      scan.retryAt = now + monitorLimits.eventRetryMs
    }
    if (caller.aborted || best.hash !== this.source.getBestHead().hash) return
    return this.repo.recordEventScan(expected, scan)
  }

  private async provisional(
    best: BlockRef,
    first: number,
    due: (hash: BlockRef["hash"]) => boolean,
    signal: AbortSignal,
  ) {
    const ancestry = new TargetAncestry(best, this.source, signal)
    for (let i = 0; i < monitorLimits.eventSearchBatch; i++) {
      const height = Math.max(first, this.#nextHeight ?? first)
      if (height >= best.number) {
        this.#nextHeight = first
        break
      }
      this.#nextHeight = height + 1
      const hash = await ancestry.hashAt(height)
      if (hash && due(hash)) return { hash, number: height }
    }
  }
}
