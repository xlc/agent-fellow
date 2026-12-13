import { TargetAncestry } from "../chain/ancestry.ts"
import { type BlockRef, ChainError, type StateSource } from "../chain/source.ts"
import type { EventBranch, EventScan } from "../db/event-history.ts"
import type { StateRepository } from "../db/state-repository.ts"
import { monitorLimits } from "./limits.ts"

export async function classifyEventScans(
  repo: StateRepository,
  ancestry: TargetAncestry,
  previousFinality: number,
  finality: number,
): Promise<EventBranch[]> {
  const changes: EventBranch[] = []
  for (const scan of repo.events.provisional(previousFinality)) {
    const branch = !(await ancestry.contains(scan))
      ? "orphaned"
      : scan.number <= finality
        ? "finalized"
        : "selected"
    if (branch !== scan.branch) changes.push({ hash: scan.hash, branch })
  }
  return changes
}

export class EventScanner {
  #nextHeight?: number

  constructor(
    private readonly repo: StateRepository,
    private readonly source: StateSource,
    private readonly minimum: string,
  ) {}

  async scan(caller: AbortSignal): Promise<boolean> {
    const expected = this.repo.readCheckpoint()
    const progress = this.repo.events.progress()
    if (!expected.active || !progress?.active) return false
    const {
      best: { block: best },
      finalized,
    } = expected.active
    const first = progress.through + 1
    if (first > best.number || best.hash !== this.source.getBestHead().hash)
      return false

    const signal = AbortSignal.any([
      caller,
      AbortSignal.timeout(monitorLimits.eventReadMs),
    ])
    const now = Date.now()
    let target: Pick<BlockRef, "hash" | "number"> | undefined
    try {
      target = await this.target(best, finalized, first, now, signal)
    } catch (error) {
      if (caller.aborted || error instanceof ChainError) return false
      throw error
    }
    if (!target || caller.aborted) return false

    let scan: EventScan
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
      scan = {
        hash: target.hash,
        height: target.number,
        branch: target.number <= finalized.number ? "finalized" : "selected",
        minimum: this.minimum,
        live: target.hash === best.hash,
        matches: transfers.filter(({ amount }) => BigInt(amount) >= minimum),
        error: null,
        retryAt: null,
      }
    } catch (error) {
      if (caller.aborted) return false
      scan = this.failed(
        target.hash,
        target.number,
        finalized.number,
        now,
        error,
      )
    }
    if (caller.aborted || best.hash !== this.source.getBestHead().hash)
      return false
    this.repo.recordEventScan(expected, scan)
    return true
  }

  private async target(
    best: BlockRef,
    finalized: BlockRef,
    first: number,
    now: number,
    signal: AbortSignal,
  ) {
    const due = (hash: BlockRef["hash"]) => {
      const row = this.repo.events.read(hash)
      return !row || (row.retryAt !== null && row.retryAt <= now)
    }
    if (due(best.hash)) return best
    const ancestry = new TargetAncestry(best, this.source, signal)
    for (let i = 0; i < monitorLimits.eventSearchBatch; i++) {
      const height = Math.max(first, this.#nextHeight ?? first)
      if (height >= best.number) {
        this.#nextHeight = first
        break
      }
      this.#nextHeight = height + 1
      const hash =
        height <= finalized.number
          ? await this.source.finalizedHashAt(height, finalized, signal)
          : await ancestry.hashAt(height)
      if (hash && due(hash)) return { hash, number: height }
    }
  }

  private failed(
    hash: BlockRef["hash"],
    height: number,
    finalized: number,
    now: number,
    error: unknown,
  ): EventScan {
    return {
      hash,
      height,
      branch: height <= finalized ? "finalized" : "selected",
      minimum: this.minimum,
      live: false,
      matches: [],
      error: error instanceof ChainError ? error.kind : "incomplete",
      retryAt: now + monitorLimits.eventRetryMs,
    }
  }
}
