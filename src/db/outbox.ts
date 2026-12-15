import { createHash } from "node:crypto"
import { and, asc, eq, sql } from "drizzle-orm"
import {
  type DurableFrame,
  encodeFrame,
  PROTOCOL_VERSION,
  ProtocolError,
} from "../core/protocol.ts"
import type { CheckOutcome, Hex } from "../types.ts"
import { asBytes } from "./bytes.ts"
import type { DatabaseConnection } from "./connection.ts"
import { resultOutbox } from "./monitor-schema.ts"
import type { MonitorPosition } from "./state-types.ts"

export type OutboxCursor = {
  readonly sequence: number
  readonly ordinal: number
}
type PendingFrame = OutboxCursor & {
  readonly id: string
  readonly frame: Uint8Array
}
type Receipt<Frame extends DurableFrame = DurableFrame> =
  Frame extends DurableFrame
    ? Omit<Frame, keyof MonitorPosition | "version" | "genesis" | "id">
    : never

// JSON escaping costs at most six bytes per UTF-16 code unit. Bound each
// variable string independently so even fully escaped text fits the frame.
const maxDiagnosticLength = 16_384

function compactIdentity(value: string | null) {
  if (value === null || value.length <= maxDiagnosticLength) return value
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`
}

function compactOutcome(outcome: CheckOutcome): CheckOutcome {
  const shorten = (text: string) =>
    text.length <= maxDiagnosticLength
      ? text
      : `${text.slice(0, maxDiagnosticLength).toWellFormed()}… [truncated]`
  if ("reason" in outcome)
    return { ...outcome, reason: shorten(outcome.reason) }
  if (outcome.kind === "execution-error")
    return { ...outcome, message: shorten(outcome.message) }
  return {
    ...outcome,
    ...(outcome.message !== undefined && { message: shorten(outcome.message) }),
    ...(outcome.details !== undefined && {
      details: { omitted: "Frame size limit" },
    }),
  }
}

function encodeOutboxFrame(frame: DurableFrame) {
  try {
    return encodeFrame(frame)
  } catch (error) {
    if (
      frame.kind !== "result" ||
      !(error instanceof ProtocolError) ||
      error.reason !== "frame-too-large"
    )
      throw error
    return encodeFrame({
      ...frame,
      branch: compactIdentity(frame.branch),
      runtime: compactIdentity(frame.runtime),
      outcome: compactOutcome(frame.outcome),
    })
  }
}

/** Writes use the caller's synchronous transaction on this connection. */
export class Outbox {
  constructor(
    private readonly connection: DatabaseConnection,
    readonly genesis: Hex,
  ) {}

  private get db() {
    return this.connection.db
  }

  enqueue(
    { block: { hash, number }, sequence }: MonitorPosition,
    ordinal: number,
    receipt: Receipt,
  ) {
    if (!this.connection.native.inTransaction)
      throw new Error("Outbox enqueue requires an active commit")
    const id = `${this.genesis}:${sequence}:${ordinal}`
    const frame = encodeOutboxFrame({
      ...receipt,
      version: PROTOCOL_VERSION,
      genesis: this.genesis,
      id,
      sequence,
      block: { hash, number },
    })
    this.db
      .insert(resultOutbox)
      .values({ id, sequence, ordinal, frame: Buffer.from(frame) })
      .run()
    return id
  }

  pending(
    limit: number,
    after?: OutboxCursor,
    throughSequence?: number,
  ): PendingFrame[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("Invalid outbox batch size")
    return this.db
      .select()
      .from(resultOutbox)
      .where(
        and(
          after === undefined
            ? undefined
            : sql`(${resultOutbox.sequence}, ${resultOutbox.ordinal}) > (${after.sequence}, ${after.ordinal})`,
          throughSequence === undefined
            ? undefined
            : sql`${resultOutbox.sequence} <= ${throughSequence}`,
        ),
      )
      .orderBy(asc(resultOutbox.sequence), asc(resultOutbox.ordinal))
      .limit(limit)
      .all()
      .map((row) => ({ ...row, frame: asBytes(row.frame) }))
  }

  acknowledge(id: string): boolean {
    return (
      this.db
        .delete(resultOutbox)
        .where(eq(resultOutbox.id, id))
        .returning({ id: resultOutbox.id })
        .get() !== undefined
    )
  }
}
