import { isDeepStrictEqual } from "node:util"
import { Blake2256 } from "@polkadot-api/substrate-bindings"
import { z } from "zod"
import {
  abortable,
  bytes,
  fromHex,
  hash as parseHash,
  toHex,
} from "../chain/rpc.ts"
import type { BlockRef, Hex } from "../chain/source.ts"
import { blockIdentitySchema, hashSchema } from "../types.ts"

type Block = Pick<BlockRef, "hash" | "number">
const integer = z.int().nonnegative()
const callIdentity = { callHash: hashSchema, length: integer }
export const operationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("note-preimage"), ...callIdentity }),
  z.strictObject({
    kind: z.literal("submit"),
    ...callIdentity,
    track: integer,
    origin: z.custom<Hex>(
      (v) => typeof v === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(v),
    ),
    enactment: z.strictObject({
      kind: z.enum(["at", "after"]),
      blocks: integer,
    }),
  }),
  z.strictObject({
    kind: z.literal("vote"),
    index: integer,
    account: z.string().min(1),
    vote: z.enum(["aye", "nay"]),
  }),
])
export type Operation = z.output<typeof operationSchema>
const mortality = {
  nonce: integer,
  runtime: hashSchema,
  birth: integer,
  death: integer,
  finalizedBeforeBroadcast: blockIdentitySchema,
}
function canLand(value: {
  birth: number
  death: number
  finalizedBeforeBroadcast: { number: number }
}) {
  return (
    value.death >
    Math.max(value.birth, value.finalizedBeforeBroadcast.number + 1)
  )
}
export const transactionContextSchema = z
  .strictObject(mortality)
  .refine(canLand, "Transaction mortality excludes every future block")
export const submissionSchema = z
  .strictObject({
    ...mortality,
    genesis: hashSchema,
    delegate: z.string().min(1),
    proxyFor: z.string().min(1),
    extrinsicHash: hashSchema,
    operation: operationSchema,
  })
  .refine(canLand, "Transaction mortality excludes every future block")
export type SubmissionEvidence = z.output<typeof submissionSchema>
export type EventReceipt = {
  outer: "ok" | "failed" | null
  proxy: "ok" | "failed" | null
  operation: Operation | null
  /** Index emitted by the referendum submission. */
  referendum: number | null
}
export type FinalizedBody = {
  block: Block
  parentHash: Hex
  extrinsics: readonly Hex[] | null
}
export type FinalizedHistory = {
  genesis: Hex
  tip: Block
  /** Canonical hash at or below this finalized tip. */
  hashAt(number: number, signal: AbortSignal): Promise<Hex | null>
  block(hash: Hex, signal: AbortSignal): Promise<FinalizedBody | null>
  /** Decode only events in ApplyExtrinsic(index), with metadata for the runtime that executed the block. */
  receipt(
    body: FinalizedBody,
    index: number,
    expected: Operation,
    signal: AbortSignal,
  ): Promise<EventReceipt | null>
}
export type Settlement =
  | { status: "pending" | "expired" }
  | {
      status: "unresolved"
      reason: "chain" | "mortality" | "history" | "conflict" | "events"
    }
  | {
      status: "failed"
      block: Block
      index: number
      dispatch: "outer" | "proxy"
    }
  | {
      status: "confirmed"
      block: Block
      index: number
      referendum: number | null
    }

function inclusion(
  receipt: EventReceipt | null,
  expected: Operation,
  block: Block,
  index: number,
): Settlement {
  if (receipt?.outer === "failed")
    return { status: "failed", block, index, dispatch: "outer" }
  if (receipt?.outer !== "ok") return { status: "unresolved", reason: "events" }
  if (receipt.proxy === "failed")
    return { status: "failed", block, index, dispatch: "proxy" }
  if (receipt.proxy !== "ok" || !isDeepStrictEqual(receipt.operation, expected))
    return { status: "unresolved", reason: "events" }
  if (
    expected.kind === "submit" &&
    (receipt.referendum === null ||
      !Number.isSafeInteger(receipt.referendum) ||
      receipt.referendum < 0)
  )
    return { status: "unresolved", reason: "events" }
  return {
    status: "confirmed",
    block,
    index,
    referendum: expected.kind === "submit" ? receipt.referendum : null,
  }
}

export function matchingExtrinsics(
  extrinsics: readonly string[],
  extrinsicHash: Hex,
) {
  return extrinsics.flatMap((raw, index) =>
    toHex(Blake2256(fromHex(bytes(raw)))) === extrinsicHash ? [index] : [],
  )
}

/** Classify immutable broadcast evidence using canonical history; pool and best-chain status are provisional. */
export async function reconcileSubmission(
  attempt: SubmissionEvidence,
  history: FinalizedHistory,
  signal: AbortSignal,
): Promise<Settlement> {
  signal.throwIfAborted()
  if (attempt.genesis !== history.genesis)
    return { status: "unresolved", reason: "chain" }
  const extrinsicHash = parseHash(attempt.extrinsicHash)
  const { birth, death, finalizedBeforeBroadcast: anchor } = attempt
  if (
    !Number.isSafeInteger(birth) ||
    !Number.isSafeInteger(death) ||
    birth < 0 ||
    !canLand(attempt)
  )
    return { status: "unresolved", reason: "mortality" }
  if (history.tip.number < anchor.number) return { status: "pending" }
  const canonical = (height: number) =>
    height === history.tip.number
      ? Promise.resolve(history.tip.hash)
      : abortable(history.hashAt(height, signal), signal)
  const before = await canonical(anchor.number)
  if (before === null) return { status: "unresolved", reason: "history" }
  if (before !== anchor.hash)
    return { status: "unresolved", reason: "conflict" }
  const last = Math.min(history.tip.number, death - 1)
  const first = Math.max(anchor.number + 1, birth)
  if (last < first) return { status: "pending" }
  let complete = true
  let hash = await canonical(last)
  for (let height = last; height >= first; height--) {
    signal.throwIfAborted()
    if (!hash) return { status: "unresolved", reason: "history" }
    const body: FinalizedBody | null = await abortable(
      history.block(hash, signal),
      signal,
    )
    if (!body) return { status: "unresolved", reason: "history" }
    if (body.block.hash !== hash || body.block.number !== height)
      return { status: "unresolved", reason: "conflict" }
    if (height === anchor.number + 1 && body.parentHash !== anchor.hash)
      return { status: "unresolved", reason: "conflict" }
    if (body.extrinsics === null) complete = false
    else {
      const matches = matchingExtrinsics(body.extrinsics, extrinsicHash)
      const [index] = matches
      if (matches.length > 1)
        return { status: "unresolved", reason: "conflict" }
      if (index !== undefined)
        return inclusion(
          await abortable(
            history.receipt(body, index, attempt.operation, signal),
            signal,
          ),
          attempt.operation,
          body.block,
          index,
        )
    }
    hash = body.parentHash
  }
  if (!complete) return { status: "unresolved", reason: "history" }
  return history.tip.number >= death - 1
    ? { status: "expired" }
    : { status: "pending" }
}
