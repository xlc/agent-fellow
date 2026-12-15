import { z } from "zod"
import {
  baselineSchema,
  baseUnitAmountSchema,
  cutoffSchema,
  exceedsBurst,
  positiveBalance,
} from "../statistics/outliers.ts"
import { exceeds } from "../statistics/percentiles.ts"
import { blockIdentitySchema, type Hex } from "../types.ts"
import { accountIdSchema } from "./account-balances.ts"

export const eventPhaseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ApplyExtrinsic"), value: z.int().nonnegative() }),
  z.object({ type: z.literal("Initialization") }),
  z.object({ type: z.literal("Finalization") }),
])

export const nativeTransferSchema = z.strictObject({
  index: z.int().nonnegative(),
  phase: eventPhaseSchema,
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  amount: z.string().regex(/^(?:0|[1-9][0-9]{0,38})$/),
})
export type NativeTransfer = z.output<typeof nativeTransferSchema>

const eventSourceSchema = z.strictObject({
  source: blockIdentitySchema,
  branch: z.enum(["selected", "orphaned", "finalized"]),
})

export const transferEvidenceSchema = eventSourceSchema.extend({
  transfer: nativeTransferSchema,
  minimum: z.string().regex(/^[1-9][0-9]{0,38}$/),
})

const metricSchema = cutoffSchema.extend({ value: baseUnitAmountSchema })
const outlierSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("balance-decrease"),
    account: accountIdSchema,
    before: baseUnitAmountSchema,
    after: baseUnitAmountSchema,
    minimum: positiveBalance,
  }),
  z.strictObject({
    kind: z.literal("balance-change"),
    baseline: baselineSchema,
    scoringStart: z.int().positive(),
    account: accountIdSchema,
    before: baseUnitAmountSchema,
    after: baseUnitAmountSchema,
    size: cutoffSchema,
  }),
  z.strictObject({
    kind: z.literal("balance-burst"),
    baseline: baselineSchema,
    scoringStart: z.int().positive(),
    count: metricSchema,
    decreases: metricSchema,
  }),
])
export type BalanceOutlier = z.output<typeof outlierSchema>

export const outlierEvidenceSchema = eventSourceSchema.extend({
  outlier: outlierSchema,
})

export type EventEvidence =
  | z.output<typeof transferEvidenceSchema>
  | z.output<typeof outlierEvidenceSchema>
export type EventOccurrence = EventEvidence & { genesis: Hex }

export function detectorId(event: EventEvidence) {
  return "outlier" in event ? event.outlier.kind : "large-transfer"
}

export function occurrenceKey(event: EventEvidence) {
  if ("transfer" in event) return event.transfer.index
  return event.outlier.kind === "balance-burst" ? null : event.outlier.account
}

export function matchedEvent(event: EventEvidence) {
  if ("transfer" in event)
    return BigInt(event.transfer.amount) >= BigInt(event.minimum)
  const outlier = event.outlier
  if (outlier.kind === "balance-decrease")
    return (
      BigInt(outlier.before) - BigInt(outlier.after) >= BigInt(outlier.minimum)
    )
  if (
    outlier.baseline.start > outlier.baseline.end.number ||
    outlier.baseline.end.number >= outlier.scoringStart ||
    outlier.scoringStart > event.source.number
  )
    return false
  if (outlier.kind === "balance-change") {
    const delta = BigInt(outlier.after) - BigInt(outlier.before)
    return exceeds(delta < 0n ? -delta : delta, outlier.size)
  }
  const { count, decreases } = outlier
  return exceedsBurst(
    { count: count.value, volume: decreases.value },
    { count, volume: decreases },
  )
}

export function eventEvidence(event: EventEvidence): EventEvidence {
  const { source, branch } = event
  return "outlier" in event
    ? { source, branch, outlier: event.outlier }
    : { source, branch, transfer: event.transfer, minimum: event.minimum }
}
