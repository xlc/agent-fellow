import { z } from "zod"
import { blockIdentitySchema } from "../types.ts"
import {
  type Cutoff,
  distribution,
  exceeds,
  percentileRank,
  percentileSchema,
} from "./percentiles.ts"

const percentileModel = z.strictObject({
  windowBlocks: z.int().positive(),
  trainingWindows: z.int().positive(),
  sizePercentile: percentileSchema.optional(),
  burstPercentile: percentileSchema.optional(),
  minimumTail: z.int().positive(),
  maxTrainingLagBlocks: z.int().nonnegative(),
})

export const outlierModelSettings = percentileModel.refine((settings) => {
  const { sizePercentile, burstPercentile, trainingWindows, minimumTail } =
    settings
  if (!sizePercentile && !burstPercentile) return false
  if (!Number.isSafeInteger(trainingHorizon(settings))) return false
  if (burstPercentile === undefined) return true
  // Other field checks may already have failed. Only rank valid inputs.
  if (
    !Number.isSafeInteger(trainingWindows) ||
    !percentileSchema.safeParse(burstPercentile).success
  )
    return false
  return (
    trainingWindows - percentileRank(trainingWindows, burstPercentile) >=
    minimumTail
  )
})

export function trainingHorizon(settings: z.output<typeof percentileModel>) {
  return (
    settings.windowBlocks * (settings.trainingWindows + 1) +
    settings.maxTrainingLagBlocks
  )
}

export type OutlierModelSettings = z.output<typeof outlierModelSettings>

export const positiveBalance = z
  .string()
  .refine(
    (value) => /^[1-9][0-9]{0,38}$/.test(value) && BigInt(value) < 2n ** 128n,
  )
export const decreasePolicy = z.strictObject({
  minimumDecrease: positiveBalance,
})
export const balancePolicy = z.union([decreasePolicy, outlierModelSettings])
export type BalancePolicy = z.output<typeof balancePolicy>
export const recentBalanceBlocks = 100

export const baseUnitAmountSchema = z.string().regex(/^(?:0|[1-9][0-9]*)$/)
export const cutoffSchema = z.strictObject({
  percentile: percentileSchema,
  samples: z.int().positive(),
  cutoff: baseUnitAmountSchema,
})
export const baselineSchema = z.strictObject({
  revision: z.string().min(1),
  start: z.int().positive(),
  end: blockIdentitySchema,
})
export type Baseline = z.output<typeof baselineSchema>
export type OutlierFacts = { amounts: string[]; count: number; volume: string }
export type BlockFacts = OutlierFacts & z.output<typeof blockIdentitySchema>
type BurstCutoffs = { count: Cutoff; volume: Cutoff }
export type Limits = {
  baseline: Baseline
  size?: Cutoff
  burst?: BurstCutoffs
}
export type ModelSnapshot =
  | Limits
  | { reason: "warming-up" | "coverage-gap" | "stale" | "insufficient-tail" }

/** Fit sizes from absolute changes and bursts from count and total decreases. */
export function outlierFacts(deltas: Iterable<bigint>): OutlierFacts {
  const amounts: string[] = []
  let decreases = 0n
  for (const delta of deltas) {
    if (delta === 0n) continue
    const magnitude = delta < 0n ? -delta : delta
    amounts.push(magnitude.toString())
    if (delta < 0n) decreases += magnitude
  }
  return { amounts, count: amounts.length, volume: decreases.toString() }
}

export function windowStart(height: number, width: number) {
  return height - ((height - 1) % width)
}

export function completeRange(
  rows: readonly Pick<BlockFacts, "number">[],
  start: number,
  end: number,
) {
  return (
    rows.length === end - start + 1 &&
    rows.every((row, index) => row.number === start + index)
  )
}

export function windowTotals(
  rows: readonly Pick<OutlierFacts, "count" | "volume">[],
) {
  let count = 0n
  let volume = 0n
  for (const row of rows) {
    count += BigInt(row.count)
    volume += BigInt(row.volume)
  }
  return { count: count.toString(), volume: volume.toString() }
}

function trainingRange(
  scoringStart: number,
  finalized: number,
  settings: OutlierModelSettings,
) {
  const end =
    Math.floor(Math.min(scoringStart - 1, finalized) / settings.windowBlocks) *
    settings.windowBlocks
  return {
    start: end - settings.trainingWindows * settings.windowBlocks + 1,
    end,
  }
}

export function fitOutlierModel(
  settings: OutlierModelSettings,
  revision: string,
  scoringStart: number,
  finalized: number,
  availableFrom: number,
  read: (start: number, end: number) => readonly BlockFacts[],
): ModelSnapshot {
  const range = trainingRange(scoringStart, finalized, settings)
  if (range.start < availableFrom) return { reason: "warming-up" }
  if (scoringStart - 1 - range.end > settings.maxTrainingLagBlocks)
    return { reason: "stale" }
  const rows = read(range.start, range.end)
  const last = rows.at(-1)
  if (!last || !completeRange(rows, range.start, range.end))
    return { reason: "coverage-gap" }
  const size = settings.sizePercentile
    ? distribution(
        rows.flatMap(({ amounts }) => amounts.map(BigInt)),
        settings.sizePercentile,
        settings.minimumTail,
      )
    : undefined
  let burst: Limits["burst"]
  if (settings.burstPercentile) {
    const counts: bigint[] = []
    const volumes: bigint[] = []
    for (let index = 0; index < rows.length; index += settings.windowBlocks) {
      const totals = windowTotals(
        rows.slice(index, index + settings.windowBlocks),
      )
      counts.push(BigInt(totals.count))
      volumes.push(BigInt(totals.volume))
    }
    const count = distribution(
      counts,
      settings.burstPercentile,
      settings.minimumTail,
    )
    const volume = distribution(
      volumes,
      settings.burstPercentile,
      settings.minimumTail,
    )
    if (count && volume) burst = { count, volume }
  }
  if (!size && !burst) return { reason: "insufficient-tail" }
  const baseline = {
    revision,
    start: range.start,
    end: { hash: last.hash, number: last.number },
  }
  return { baseline, size, burst }
}

export function exceedsBurst(
  totals: { count: string; volume: string },
  cutoffs: BurstCutoffs,
) {
  return (
    exceeds(totals.count, cutoffs.count) ||
    exceeds(totals.volume, cutoffs.volume)
  )
}
