import { and, asc, eq, sql } from "drizzle-orm"
import {
  type AckFrame,
  type DurableFrame,
  encodeFrame,
  PROTOCOL_VERSION,
  ProtocolError,
} from "../core/protocol.ts"
import type { Hex } from "../types.ts"
import { asBytes } from "./bytes.ts"
import type { DatabaseConnection } from "./connection.ts"
import { resultOutbox } from "./monitor-schema.ts"

export type OutboxCursor = {
  readonly sequence: number
  readonly ordinal: number
}
export type PendingFrame = OutboxCursor & {
  readonly id: string
  readonly frame: Uint8Array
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
    // A check's diagnostic or branch key can exceed the wire limit.
    return encodeFrame({
      ...frame,
      branch: null,
      outcome: {
        kind: "execution-error",
        message: "Invariant result exceeds the monitor frame size limit",
      },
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

  enqueue(frame: DurableFrame, ordinal: number) {
    if (!this.connection.native.inTransaction)
      throw new Error("Outbox enqueue requires an active commit")
    if (frame.genesis !== this.genesis || frame.version !== PROTOCOL_VERSION) {
      throw new Error(
        "Outbox frame belongs to a different chain or protocol version",
      )
    }
    this.db
      .insert(resultOutbox)
      .values({
        id: frame.id,
        sequence: frame.sequence,
        ordinal,
        frame: Buffer.from(encodeOutboxFrame(frame)),
      })
      .run()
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

  acknowledge(ack: AckFrame): boolean {
    if (
      ack.genesis !== this.genesis ||
      ack.kind !== "ack" ||
      ack.version !== PROTOCOL_VERSION
    )
      return false
    return (
      this.db
        .delete(resultOutbox)
        .where(eq(resultOutbox.id, ack.id))
        .returning({ id: resultOutbox.id })
        .get() !== undefined
    )
  }
}
