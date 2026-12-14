import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { z } from "zod"
import { nativeTransferSchema } from "../src/chain/event-evidence.ts"
import {
  type BlockFacts,
  completeRange,
  exceedsBurst,
  fitOutlierModel,
  type ModelSnapshot,
  outlierFacts,
  outlierModelSettings,
  windowStart,
  windowTotals,
} from "../src/statistics/outliers.ts"
import { exceeds } from "../src/statistics/percentiles.ts"
import { hashSchema } from "../src/types.ts"

const [historyPath, settingsPath, holdout, fixed, madMultiplier] =
  process.argv.slice(2)
const holdoutHeight = holdout === undefined ? undefined : Number(holdout)
if (
  !historyPath ||
  !settingsPath ||
  (holdoutHeight !== undefined &&
    (!Number.isSafeInteger(holdoutHeight) ||
      holdoutHeight < 1 ||
      !/^\d+$/.test(holdout ?? ""))) ||
  (fixed !== undefined && !/^[1-9]\d*$/.test(fixed)) ||
  (madMultiplier !== undefined &&
    (!Number.isFinite(Number(madMultiplier)) || Number(madMultiplier) <= 0))
)
  throw new Error(
    "Usage: bun scripts/replay-transfer-outliers.ts <history.ndjson> <settings.json> [holdout-height] [fixed-base-units] [log-mad-multiplier]",
  )
const settings = outlierModelSettings.parse(await Bun.file(settingsPath).json())
if (
  holdoutHeight !== undefined &&
  settings.burstPercentile &&
  windowStart(holdoutHeight, settings.windowBlocks) !== holdoutHeight
)
  throw new Error("The holdout must start on a burst window boundary")
const fixedCutoff = fixed === undefined ? undefined : BigInt(fixed)
const record = z.object({
  genesis: hashSchema,
  number: z.int().positive(),
  hash: hashSchema.nullable(),
  parent: hashSchema.nullable(),
  timestamp: z.int().nonnegative().max(8.64e15).nullable(),
  transfers: z.array(nativeTransferSchema).optional(),
  error: z.string().optional(),
})
const days = new Map<
  string,
  {
    blocks: number
    missing: number
    size: number
    sizeUnavailable: number
    burst: number
    burstWindows: number
    burstUnavailable: number
    fixed: number
    both: number
    mad: number
  }
>()
const input = createInterface({
  input: createReadStream(historyPath),
  crlfDelay: Infinity,
})
const history: BlockFacts[] = []
let seen = 0
let availableFrom = 0
let previous: z.output<typeof record> | undefined
let scoringStart = 0
let model: ModelSnapshot | undefined
let windowSizeAlerts = 0
let madCutoff: number | undefined
function median(values: number[]) {
  values.sort((a, b) => a - b)
  const low = values[Math.floor((values.length - 1) / 2)]
  const high = values[Math.floor(values.length / 2)]
  return low === undefined || high === undefined ? undefined : (low + high) / 2
}
for await (const line of input) {
  if (!line.trim()) continue
  const row = record.parse(JSON.parse(line))
  if (previous && row.genesis !== previous.genesis)
    throw new Error("Replay input must contain exactly one chain")
  if (
    previous &&
    (row.number !== previous.number + 1 ||
      (previous.hash && row.parent && row.parent !== previous.hash))
  )
    throw new Error(
      `History is discontinuous at #${row.number}; use explicit missing scan rows`,
    )
  if (!availableFrom) availableFrom = row.number
  previous = row
  const start = windowStart(row.number, settings.windowBlocks)
  if (start !== scoringStart) {
    scoringStart = start
    windowSizeAlerts = 0
    const retainFrom = start - settings.windowBlocks * settings.trainingWindows
    const expired = history.findIndex((block) => block.number >= retainFrom)
    if (expired < 0) history.length = 0
    else if (expired > 0) history.splice(0, expired)
    model = fitOutlierModel(
      settings,
      "replay",
      start,
      start - 1,
      availableFrom,
      // History has been trimmed to the training range and contains only earlier blocks.
      () => history,
    )
    madCutoff = undefined
    if (madMultiplier && completeRange(history, retainFrom, start - 1)) {
      const amounts = history.flatMap((block) =>
        block.amounts.map((amount) => Math.log(Number(amount))),
      )
      const center = median(amounts)
      if (center !== undefined) {
        const spread = median(
          amounts.map((amount) => Math.abs(amount - center)),
        )
        if (spread) madCutoff = center + Number(madMultiplier) * spread
      }
    }
    console.log(
      JSON.stringify({ kind: "model", start, model, madLogCutoff: madCutoff }),
    )
  }
  const phase =
    holdoutHeight === undefined || row.number >= holdoutHeight
      ? "evaluation"
      : "tuning"
  const date =
    row.timestamp === null
      ? "unknown-date"
      : new Date(row.timestamp).toISOString().slice(0, 10)
  const key = `${phase}:${date}`
  const day = days.get(key) ?? {
    blocks: 0,
    missing: 0,
    size: 0,
    sizeUnavailable: 0,
    burst: 0,
    burstWindows: 0,
    burstUnavailable: 0,
    fixed: 0,
    both: 0,
    mad: 0,
  }
  days.set(key, day)
  seen++
  const closesBurstWindow =
    settings.burstPercentile !== undefined &&
    row.number === start + settings.windowBlocks - 1
  if (!row.hash || !row.transfers || row.error) {
    day.missing++
    if (closesBurstWindow) day.burstUnavailable++
    continue
  }
  day.blocks++
  const facts = outlierFacts(row.transfers.map(({ amount }) => -BigInt(amount)))
  history.push({ ...facts, hash: row.hash, number: row.number })
  if (fixedCutoff !== undefined)
    day.fixed += row.transfers.filter(
      ({ amount }) => BigInt(amount) >= fixedCutoff,
    ).length
  if (madCutoff !== undefined) {
    for (const transfer of row.transfers) {
      if (Math.log(Number(transfer.amount)) <= madCutoff) continue
      day.mad++
      console.log(
        JSON.stringify({
          kind: "transfer-size-mad",
          phase,
          number: row.number,
          hash: row.hash,
          transfer,
        }),
      )
    }
  }
  const limits = model && "baseline" in model ? model : undefined
  if (limits?.size) {
    for (const transfer of row.transfers) {
      if (!exceeds(transfer.amount, limits.size)) continue
      day.size++
      windowSizeAlerts++
      console.log(
        JSON.stringify({
          kind: "transfer-size",
          phase,
          number: row.number,
          hash: row.hash,
          transfer,
          cutoff: limits.size,
        }),
      )
    }
  } else if (settings.sizePercentile) day.sizeUnavailable++
  if (closesBurstWindow) {
    const rows = history.slice(-settings.windowBlocks)
    const burst = limits?.burst
    if (!burst || !completeRange(rows, start, row.number)) {
      day.burstUnavailable++
      continue
    }
    day.burstWindows++
    const totals = windowTotals(rows)
    if (exceedsBurst(totals, burst)) {
      day.burst++
      if (windowSizeAlerts > 0) day.both++
      console.log(
        JSON.stringify({
          kind: "transfer-burst",
          phase,
          start,
          number: row.number,
          hash: row.hash,
          totals,
          cutoffs: burst,
        }),
      )
    }
  }
}
if (!previous) throw new Error("History is empty")
if (
  holdoutHeight !== undefined &&
  (holdoutHeight < availableFrom || holdoutHeight > previous.number)
)
  throw new Error("The holdout must start within the recorded history")
console.log(
  JSON.stringify({
    kind: "summary",
    genesis: previous.genesis,
    blocks: seen,
    days: Object.fromEntries(days),
  }),
)
