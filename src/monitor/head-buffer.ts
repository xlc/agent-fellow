import { checkSignal } from "../chain/rpc.ts"
import {
  type BestHeadEvent,
  ChainError,
  type HeadEvent,
  type PinnedBlock,
  type StateSource,
} from "../chain/source.ts"
import { monitorLimits } from "./limits.ts"

type Recovery =
  | "startup"
  | "head-gap"
  | "branch-change"
  | "overflow"
  | "storage-gap"
type Target = { head: BestHeadEvent; recovery: Recovery | null }

export type HeadRun = Target & {
  pin: PinnedBlock
  /** Check after synchronous settlement, immediately before entering the durable commit. */
  check(): void
}

/** One consumer owns transitions. The head subscription keeps feeding this buffer during I/O. */
export class BestHeadBuffer {
  #latest?: BestHeadEvent
  #queued: (Target & { release: () => void })[] = []
  #active?: AbortController

  constructor(
    private readonly source: Pick<StateSource, "withBlock" | "retainBlock">,
    private readonly limits: Pick<
      typeof monitorLimits,
      "maxBufferedHeads" | "evaluationTimeoutMs"
    > = monitorLimits,
    private readonly monotonicNow = () => performance.now(),
  ) {}

  get pending() {
    return this.#queued.length > 0
  }

  observe(head: Exclude<HeadEvent, { kind: "finalized" }>): Recovery | null {
    if (head.kind === "storage-gap") return this.#recover("storage-gap")
    if (head.kind === "head-gap") {
      this.#latest = head.best
      return this.#recover("head-gap")
    }
    const last = this.#latest
    if (last?.block.hash === head.block.hash) return null
    this.#latest = head
    if (!last) return this.#recover("startup")
    if (head.block.number > last.block.number + 1)
      return this.#recover("head-gap")
    if (
      head.block.parentHash !== last.block.hash ||
      head.block.number !== last.block.number + 1
    )
      return this.#recover("branch-change")
    if (this.#queued.length >= this.limits.maxBufferedHeads)
      return this.#recover("overflow")
    this.#queued.push(this.#retain(head, null))
    return null
  }

  #retain(head: BestHeadEvent, recovery: Recovery | null) {
    return {
      head,
      recovery,
      release: this.source.retainBlock(head.block.hash),
    }
  }

  clear() {
    for (const item of this.#queued) item.release()
    this.#queued.length = 0
  }

  #recover(reason: Recovery): Recovery {
    this.#active?.abort(
      new ChainError("cancelled", `Head work superseded by ${reason}`),
    )
    // A pending finalized head may have only its queue lease left. Transfer it before release.
    const target = this.#latest && this.#retain(this.#latest, reason)
    this.clear()
    if (target) this.#queued.push(target)
    return reason
  }

  /** Prepare against a pin, then enter the returned synchronous commit while the run is current. */
  async runNext(
    signal: AbortSignal,
    prepare: (run: HeadRun) => Promise<() => undefined>,
  ): Promise<boolean> {
    checkSignal(signal)
    if (this.#active) throw new Error("A head transition is already running")
    const target = this.#queued.shift()
    if (!target) return false
    const controller = new AbortController()
    this.#active = controller
    const deadline = this.monotonicNow() + this.limits.evaluationTimeoutMs
    const runSignal = AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(this.limits.evaluationTimeoutMs),
    ])
    try {
      await this.source.withBlock(
        target.head.block.hash,
        runSignal,
        async (pin) => {
          const check = () => {
            checkSignal(pin.signal)
            if (this.monotonicNow() >= deadline)
              throw new ChainError(
                "incomplete",
                "Head evaluation deadline elapsed",
              )
          }
          const commit = await prepare({
            head: target.head,
            recovery: target.recovery,
            pin,
            check,
          })
          check()
          commit()
        },
      )
    } catch (error) {
      checkSignal(signal)
      // Superseded runs already have a replacement queued. Other failures end the session.
      if (!controller.signal.aborted) throw error
    } finally {
      target.release()
      this.#active = undefined
    }
    return true
  }
}
