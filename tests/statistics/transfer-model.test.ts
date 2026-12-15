import { expect, test } from "bun:test"
import { historyRow } from "../../scripts/transfer-history.ts"
import {
  type BlockFacts,
  fitOutlierModel,
  outlierFacts,
  windowTotals,
} from "../../src/statistics/outliers.ts"
import { distribution } from "../../src/statistics/percentiles.ts"
import type { Hex } from "../../src/types.ts"

const settings = {
  windowBlocks: 2,
  trainingWindows: 3,
  sizePercentile: "50",
  burstPercentile: "50",
  minimumTail: 1,
  maxTrainingLagBlocks: 2,
}

function fact(number: number, ...values: string[]): BlockFacts {
  const hash: Hex = `0x${number.toString(16).padStart(64, "0")}`
  return {
    ...outlierFacts(values.map((amount) => -BigInt(amount))),
    number,
    hash,
  }
}

test("fits exact size, count, and volume ranks from complete earlier windows", () => {
  const rows = [
    fact(1, "10", "7", "12"),
    fact(2),
    fact(3, "2", "5", "0"),
    fact(4),
    fact(5, "100", "29", "1", "1"),
    fact(6),
    fact(7, "99999999"),
    fact(8),
  ]
  const fit = (start: number, finalized: number, skip?: number) =>
    fitOutlierModel(settings, "1", start, finalized, 1, (first, end) =>
      rows.filter(
        ({ number }) => number >= first && number <= end && number !== skip,
      ),
    )
  expect(fit(7, 8)).toEqual({
    baseline: {
      revision: "1",
      start: 1,
      end: { number: 6, hash: fact(6).hash },
    },
    size: { samples: 9, percentile: "50", cutoff: "7" },
    burst: {
      count: { samples: 3, percentile: "50", cutoff: "3" },
      volume: { samples: 3, percentile: "50", cutoff: "29" },
    },
  })
  expect(fit(7, 8, 2)).toEqual({ reason: "coverage-gap" })
  expect(fit(7, 5)).toEqual({ reason: "warming-up" })
  expect(fit(11, 6)).toEqual({ reason: "stale" })
  expect(distribution([1n, 5n, 10n], "99.9", 1)).toBeUndefined()
  const maximum = 2n ** 128n - 1n
  expect(
    windowTotals([fact(1, String(maximum)), fact(2, String(maximum))]),
  ).toEqual({
    count: "2",
    volume: String(maximum * 2n),
  })
})

test("history replay distinguishes explicit gaps from malformed or duplicated samples", () => {
  const transfer = {
    index: 1,
    phase: { type: "Initialization" },
    from: "Alice",
    to: "Bob",
    amount: "7",
  } as const
  const first = {
    genesis: fact(0).hash,
    number: 1,
    parent: fact(0).hash,
    hash: fact(1).hash,
    timestamp: null,
  }
  const gap = {
    ...first,
    number: 2,
    parent: null,
    hash: null,
    error: "unavailable",
  }
  const covered = {
    ...first,
    transfers: [transfer, { ...transfer, index: 10 }],
  }
  expect(historyRow.parse(covered)).toEqual(covered)
  expect(historyRow.parse(gap)).toEqual(gap)
  for (const invalid of [
    { ...covered, transfers: [transfer, transfer] },
    { ...covered, transfers: [{ ...transfer, amount: String(2n ** 128n) }] },
    { ...covered, error: "unavailable" },
    { ...covered, parent: null },
  ])
    expect(historyRow.safeParse(invalid).success).toBe(false)
})
