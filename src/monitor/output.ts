import {
  encodeFrame,
  type MonitorFrame,
  PROTOCOL_VERSION,
  type ReadyCheckpoint,
} from "../core/protocol.ts"
import type { Outbox, OutboxCursor } from "../db/outbox.ts"

type Ready = Pick<ReadyCheckpoint, "block" | "finalized">

/** One ordered pipe per child session. Only ACKs remove durable frames. */
export class MonitorOutput {
  #tail = Promise.resolve()
  #cursor?: OutboxCursor
  #target?: {
    sequence: number
    evaluationSequence: number
    ready: Ready | null
  }
  #draining?: Promise<void>
  #ineligible = false

  constructor(
    private readonly outbox: Pick<Outbox, "genesis" | "pending">,
    private readonly write: (bytes: Uint8Array) => Promise<void>,
  ) {}

  #enqueue(frame: () => Uint8Array | undefined) {
    this.#tail = this.#tail.then(async () => {
      const bytes = frame()
      if (bytes) await this.write(bytes)
    })
    return this.#tail
  }

  #frame(
    status:
      | Omit<Extract<MonitorFrame, { kind: "health" }>, "version" | "genesis">
      | { kind: "heartbeat" }
      | { kind: "evaluation"; phase: "started" | "finished" },
  ) {
    return encodeFrame({
      version: PROTOCOL_VERSION,
      genesis: this.outbox.genesis,
      ...status,
    })
  }

  heartbeat() {
    return this.#enqueue(() => this.#frame({ kind: "heartbeat" }))
  }

  evaluation(phase: "started" | "finished") {
    if (phase === "finished") this.#invalidate()
    return this.#enqueue(() => this.#frame({ kind: "evaluation", phase }))
  }

  #invalidate() {
    if (this.#target) this.#target.ready = null
    this.#ineligible = true
  }

  revoke() {
    const alreadyIneligible = this.#ineligible
    this.#invalidate()
    if (alreadyIneligible) return this.#tail
    return this.#enqueue(() =>
      this.#frame({ kind: "health", state: { kind: "ineligible" } }),
    )
  }

  /** Wake after commit. Startup replay passes null until a fresh evaluation commits. */
  publish(
    sequence: number,
    ready: Ready | null,
    evaluationSequence = sequence,
  ) {
    this.#target = { sequence, evaluationSequence, ready }
    this.#draining ??= Promise.resolve().then(() => this.#drain())
    return this.#draining
  }

  async #drain() {
    try {
      while (this.#target) {
        const target = this.#target
        const batch = this.outbox.pending(32, this.#cursor, target.sequence)
        if (batch.length) {
          for (const row of batch) {
            await this.#enqueue(() => row.frame)
            this.#cursor = { sequence: row.sequence, ordinal: row.ordinal }
          }
          continue
        }
        await this.#enqueue(() => {
          if (target !== this.#target || !target.ready) return
          this.#ineligible = false
          return this.#frame({
            kind: "health",
            state: {
              kind: "ready",
              ...target.ready,
              sequence: target.evaluationSequence,
            },
          })
        })
        if (target === this.#target) this.#target = undefined
      }
    } finally {
      this.#draining = undefined
    }
  }
}
