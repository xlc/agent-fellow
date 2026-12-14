import { z } from "zod"

export const percentileSchema = z
  .string()
  .regex(/^(?:[1-9][0-9]?|0)(?:\.[0-9]{1,6})?$/)
  .refine((value) => Number(value) > 0)

export type Cutoff = { percentile: string; samples: number; cutoff: string }

export function percentileRank(samples: number, percentile: string) {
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

export function exceeds(
  value: bigint | string,
  cutoff: Pick<Cutoff, "cutoff">,
) {
  return BigInt(value) > BigInt(cutoff.cutoff)
}
