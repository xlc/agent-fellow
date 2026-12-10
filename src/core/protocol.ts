import { z } from "zod"
import { monitorConfigSchema } from "../config.ts"
import {
  blockIdentitySchema,
  checkOutcomeSchema,
  type Hex,
  hashSchema,
  idSchema,
} from "../types.ts"

export const PROTOCOL_VERSION = 1
export const MAX_FRAME_BYTES = 1024 * 1024

const envelope = { version: z.literal(PROTOCOL_VERSION), genesis: hashSchema }
const checkpoint = { block: blockIdentitySchema, sequence: z.int().positive() }
const resultSchema = z
  .strictObject({
    ...envelope,
    ...checkpoint,
    kind: z.literal("result"),
    id: idSchema,
    checkId: idSchema,
    revision: idSchema,
    runtime: z.string().min(1).nullable(),
    branch: z.string().min(1).nullable(),
    observedAt: z.int().nonnegative(),
    outcome: checkOutcomeSchema,
  })
  .refine((frame) => {
    if (frame.outcome.kind !== "evaluated") return true
    return frame.runtime !== null && frame.branch !== null
  })

const monitorFrameSchema = z.discriminatedUnion("kind", [
  resultSchema,
  z.strictObject({
    ...envelope,
    ...checkpoint,
    kind: z.literal("correction"),
    id: idSchema,
    orphanedResultId: idSchema,
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal("health"),
    state: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("ineligible") }),
      z.strictObject({ kind: z.literal("ready"), ...checkpoint }),
    ]),
  }),
  z.strictObject({ ...envelope, kind: z.literal("heartbeat") }),
  z.strictObject({
    ...envelope,
    kind: z.literal("evaluation"),
    phase: z.enum(["started", "finished"]),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal("metrics"),
    values: z.record(idSchema, z.number()),
  }),
])

const coreFrameSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...envelope,
    kind: z.literal("init"),
    config: monitorConfigSchema,
  }),
  z.strictObject({ ...envelope, kind: z.literal("ack"), id: idSchema }),
  z.strictObject({ ...envelope, kind: z.literal("shutdown") }),
])

const frameSchema = z.union([monitorFrameSchema, coreFrameSchema])
const versionSchema = z.object({ version: z.literal(PROTOCOL_VERSION) })
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const encoder = new TextEncoder()

export type MonitorFrame = z.output<typeof monitorFrameSchema>
export type CoreFrame = z.output<typeof coreFrameSchema>
export type ResultFrame = Extract<MonitorFrame, { kind: "result" }>
export type DurableFrame = Extract<
  MonitorFrame,
  { kind: "result" | "correction" }
>
export type AckFrame = Extract<CoreFrame, { kind: "ack" }>

type ProtocolFailure =
  | "frame-too-large"
  | "invalid-json"
  | "invalid-payload"
  | "incompatible-version"
  | "wrong-genesis"
  | "unexpected-frame"
  | "unexpected-checkpoint"
  | "truncated-frame"
  | "session-closed"

export class ProtocolError extends Error {
  constructor(readonly reason: ProtocolFailure) {
    super(`Monitor protocol failure (${reason})`)
  }
}

export function encodeFrame(
  frame: MonitorFrame | CoreFrame,
  maxBytes = MAX_FRAME_BYTES,
): Uint8Array {
  let json: string
  try {
    json = JSON.stringify(frameSchema.parse(frame))
  } catch {
    throw new ProtocolError("invalid-payload")
  }
  const bytes = encoder.encode(`${json}\n`)
  if (bytes.length - 1 > maxBytes) throw new ProtocolError("frame-too-large")
  return bytes
}

export async function writeFrame(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  frame: MonitorFrame | CoreFrame,
) {
  await writer.write(encodeFrame(frame))
}

async function* lines(chunks: AsyncIterable<Uint8Array>, maxBytes: number) {
  let buffer: Uint8Array | undefined
  let used = 0
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const part = chunk.subarray(start, end)
      if (used + part.length > maxBytes)
        throw new ProtocolError("frame-too-large")
      if (newline !== -1 && used === 0) {
        yield part
      } else {
        buffer ??= new Uint8Array(maxBytes)
        buffer.set(part, used)
        used += part.length
        if (newline !== -1) {
          yield buffer.subarray(0, used)
          used = 0
        }
      }
      start = end + 1
    }
  }
  if (used !== 0) throw new ProtocolError("truncated-frame")
}

function parseFrame<T extends MonitorFrame | CoreFrame>(
  line: Uint8Array,
  schema: z.ZodType<T>,
): T {
  let value: unknown
  try {
    value = JSON.parse(decoder.decode(line))
  } catch {
    throw new ProtocolError("invalid-json")
  }
  if (!versionSchema.safeParse(value).success)
    throw new ProtocolError("incompatible-version")
  try {
    const parsed = schema.safeParse(value)
    if (parsed.success) return parsed.data
  } catch {
    // A nested payload can exhaust the validator's stack. The session fails the same way.
  }
  throw new ProtocolError("invalid-payload")
}

export async function* readCoreFrames(
  chunks: AsyncIterable<Uint8Array>,
  maxBytes = MAX_FRAME_BYTES,
): AsyncGenerator<CoreFrame> {
  let genesis: Hex | undefined
  for await (const line of lines(chunks, maxBytes)) {
    const frame = parseFrame(line, coreFrameSchema)
    if (genesis === undefined) {
      if (frame.kind !== "init") throw new ProtocolError("unexpected-frame")
      genesis = frame.genesis
    } else {
      if (frame.kind === "init") throw new ProtocolError("unexpected-frame")
      if (frame.genesis !== genesis) throw new ProtocolError("wrong-genesis")
    }
    yield frame
    if (frame.kind === "shutdown") return
  }
  throw new ProtocolError("session-closed")
}

export async function* readMonitorFrames(
  chunks: AsyncIterable<Uint8Array>,
  genesis: Hex,
  maxBytes = MAX_FRAME_BYTES,
): AsyncGenerator<MonitorFrame> {
  for await (const line of lines(chunks, maxBytes)) {
    const frame = parseFrame(line, monitorFrameSchema)
    if (frame.genesis !== genesis) throw new ProtocolError("wrong-genesis")
    yield frame
  }
}

type Checkpoint = Pick<ResultFrame, "sequence" | "block">

function sameBlock(first: Checkpoint["block"], second: Checkpoint["block"]) {
  return first.hash === second.hash && first.number === second.number
}

export class MonitorReadiness {
  private checkpoint: Checkpoint | undefined
  private evaluating = false
  private ready = false
  private expiresAt: number | undefined

  constructor(
    readonly genesis: Hex,
    private readonly heartbeatTimeoutMs: number,
    private readonly evaluationTimeoutMs: number,
    private readonly monotonicNow = () => performance.now(),
  ) {
    this.expiresAt = monotonicNow() + heartbeatTimeoutMs
  }

  remainingMs() {
    return Math.max(0, (this.expiresAt ?? 0) - this.monotonicNow())
  }

  observe(frame: MonitorFrame) {
    if (frame.genesis !== this.genesis) {
      this.close()
      throw new ProtocolError("wrong-genesis")
    }
    const now = this.monotonicNow()
    if (!this.isOpen(now)) return
    switch (frame.kind) {
      case "heartbeat":
        if (!this.evaluating) this.expiresAt = now + this.heartbeatTimeoutMs
        return
      case "evaluation": {
        const entering = frame.phase === "started"
        if (entering === this.evaluating) {
          this.close()
          throw new ProtocolError("unexpected-frame")
        }
        this.evaluating = entering
        this.ready = false
        this.expiresAt =
          now + (entering ? this.evaluationTimeoutMs : this.heartbeatTimeoutMs)
        return
      }
      case "health":
        if (frame.state.kind === "ready") {
          if (this.evaluating) {
            this.close()
            throw new ProtocolError("unexpected-frame")
          }
          this.updateCheckpoint(frame.state, true)
        } else {
          this.ready = false
        }
        return
      case "result":
      case "correction":
        this.updateCheckpoint(frame, false)
        return
      case "metrics":
        return
    }
  }

  close() {
    this.expiresAt = undefined
    this.ready = false
  }

  allowsAccountingViolation(
    result: ResultFrame,
    checkId: string,
    revision: string,
    freshnessMs: number,
    now = Date.now(),
  ): boolean {
    if (!this.isOpen(this.monotonicNow()) || !this.ready) return false
    if (!this.checkpoint || result.genesis !== this.genesis) return false
    if (
      result.sequence !== this.checkpoint.sequence ||
      !sameBlock(result.block, this.checkpoint.block)
    ) {
      return false
    }
    if (result.checkId !== checkId || result.revision !== revision) return false
    if (result.runtime === null || result.branch === null) return false
    if (result.outcome.kind !== "evaluated" || result.outcome.status === "ok")
      return false
    const age = now - result.observedAt
    return age >= 0 && age <= freshnessMs
  }

  private isOpen(now: number) {
    if (this.expiresAt === undefined) return false
    if (now < this.expiresAt) return true
    this.close()
    return false
  }

  private updateCheckpoint(next: Checkpoint, ready: boolean) {
    const previous = this.checkpoint
    if (previous && next.sequence <= previous.sequence) {
      if (
        next.sequence === previous.sequence &&
        sameBlock(next.block, previous.block)
      ) {
        if (ready) this.ready = true
        return
      }
      if (!ready && next.sequence < previous.sequence) return
      this.close()
      throw new ProtocolError("unexpected-checkpoint")
    }
    this.checkpoint = { sequence: next.sequence, block: { ...next.block } }
    this.ready = ready
  }
}

type MonitorHandlers = {
  record: (frame: DurableFrame) => void | Promise<void>
  ack: (frame: AckFrame) => Promise<void>
  onStatus: (frame: Exclude<MonitorFrame, DurableFrame>) => void | Promise<void>
}

export async function receiveMonitor(
  chunks: AsyncIterable<Uint8Array>,
  readiness: MonitorReadiness,
  handlers: MonitorHandlers,
): Promise<never> {
  const source = chunks[Symbol.asyncIterator]()
  // Own transport cleanup here so a slow cancellation cannot delay revoking readiness.
  const input = {
    [Symbol.asyncIterator]: () => ({ next: () => source.next() }),
  }
  try {
    for await (const frame of readMonitorFrames(input, readiness.genesis)) {
      readiness.observe(frame)
      if (frame.kind === "result" || frame.kind === "correction") {
        await handlers.record(frame)
        await handlers.ack({
          version: PROTOCOL_VERSION,
          kind: "ack",
          genesis: frame.genesis,
          id: frame.id,
        })
      } else {
        await handlers.onStatus(frame)
      }
    }
    throw new ProtocolError("session-closed")
  } finally {
    readiness.close()
    try {
      await source.return?.()
    } catch {
      // The session failure remains the error the supervisor receives.
    }
  }
}
