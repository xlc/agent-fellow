import { z } from "zod"
import { blockIdentitySchema } from "../types.ts"

const percentile = z
  .string()
  .regex(/^(?:[1-9][0-9]?|0)(?:\.[0-9]{1,6})?$/)
  .refine((value) => Number(value) > 0)

export const transferModelShape = {
  windowBlocks: z.int().positive(),
  trainingWindows: z.int().positive(),
  sizePercentile: percentile.optional(),
  burstPercentile: percentile.optional(),
  minimumTail: z.int().positive(),
  maxTrainingLagBlocks: z.int().nonnegative(),
}

export function validTransferModel(
  settings: z.output<z.ZodObject<typeof transferModelShape>>,
) {
  return (
    (settings.sizePercentile !== undefined ||
      settings.burstPercentile !== undefined) &&
    (settings.burstPercentile === undefined ||
      (Number.isSafeInteger(settings.trainingWindows) &&
        percentile.safeParse(settings.burstPercentile).success &&
        settings.trainingWindows -
          percentileRank(settings.trainingWindows, settings.burstPercentile) >=
          settings.minimumTail)) &&
    Number.isSafeInteger(
      settings.windowBlocks * (settings.trainingWindows + 1) +
        settings.maxTrainingLagBlocks,
    )
  )
}

export const transferModelSettings = z
  .strictObject(transferModelShape)
  .refine(validTransferModel)

export type TransferModelSettings = z.output<typeof transferModelSettings>

export const planckAmount = z.string().regex(/^(?:0|[1-9][0-9]{0,63})$/)
export const cutoffSchema = z.strictObject({
  percentile,
  samples: z.int().positive(),
  cutoff: planckAmount,
})
export const baselineSchema = z.strictObject({
  revision: z.string().min(1),
  start: z.int().positive(),
  end: blockIdentitySchema,
})
export type Baseline = z.output<typeof baselineSchema>
export type Cutoff = z.output<typeof cutoffSchema>
export type TransferFacts = { amounts: string[]; count: number; volume: string }
export type BlockFacts = TransferFacts & z.output<typeof blockIdentitySchema>
type BurstCutoffs = { count: Cutoff; volume: Cutoff }
export type Limits = {
  baseline: Baseline
  size?: Cutoff
  burst?: BurstCutoffs
}
export type ModelSnapshot =
  | Limits
  | { reason: "warming-up" | "coverage-gap" | "stale" | "insufficient-tail" }

export function transferFacts(
  transfers: readonly { amount: string }[],
): TransferFacts {
  const amounts: string[] = []
  let volume = 0n
  for (const { amount } of transfers) {
    const value = BigInt(amount)
    if (value === 0n) continue
    amounts.push(amount)
    volume += value
  }
  return { amounts, count: amounts.length, volume: volume.toString() }
}

export function windowStart(height: number, width: number) {
  return height - ((height - 1) % width)
}

function percentileRank(samples: number, percentile: string) {
  const [whole, fraction = ""] = percentile.split(".")
  const numerator = BigInt(whole + fraction)
  const denominator = 100n * 10n ** BigInt(fraction.length)
  return Number((numerator * BigInt(samples) + denominator - 1n) / denominator)
}

export function distribution(
  values: bigint[],
  percentile: string,
  minimumTail: number,
): Cutoff | undefined {
  const rank = percentileRank(values.length, percentile)
  if (rank < 1 || values.length - rank < minimumTail) return
  values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const cutoff = values[rank - 1]
  if (cutoff !== undefined)
    return { percentile, samples: values.length, cutoff: cutoff.toString() }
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
  rows: readonly Pick<TransferFacts, "count" | "volume">[],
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
  settings: TransferModelSettings,
) {
  const end =
    Math.floor(Math.min(scoringStart - 1, finalized) / settings.windowBlocks) *
    settings.windowBlocks
  return {
    start: end - settings.trainingWindows * settings.windowBlocks + 1,
    end,
  }
}

export function fitTransferModel(
  settings: TransferModelSettings,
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

export function exceeds(value: string, cutoff: Cutoff) {
  return BigInt(value) > BigInt(cutoff.cutoff)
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
