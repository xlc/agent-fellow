import { createHash } from "node:crypto"
import { and, asc, between, desc, eq, gt, inArray, lte, sql } from "drizzle-orm"
import type {
  EventEvidence,
  NativeTransfer,
  TransferOutlier,
} from "../chain/event-evidence.ts"
import {
  type BlockFacts,
  completeRange,
  exceeds,
  fitTransferModel,
  type TransferModelSettings,
  transferFacts,
  windowStart,
  windowTotals,
} from "../statistics/transfers.ts"
import type { Hex } from "../types.ts"
import type { DatabaseConnection } from "./connection.ts"
import type { EventBranch, EventScan } from "./event-history.ts"
import {
  outlierBlocks,
  outlierPolicies,
  outlierWindows,
} from "./monitor-schema.ts"
import type { ActiveState } from "./state-types.ts"

type OutlierBlock = typeof outlierBlocks.$inferSelect
type Window = typeof outlierWindows.$inferSelect
export type EventReceipt = EventEvidence & { live: boolean }
const onSelectedBranch = inArray(outlierBlocks.branch, [
  "selected",
  "finalized",
])

function receipts(block: OutlierBlock): EventReceipt[] {
  const source = { hash: block.hash, number: block.height }
  return block.findings.map((finding) => ({
    source,
    branch: block.branch,
    ...finding,
  }))
}

function windowEnd(height: number, width: number) {
  return Math.ceil(height / width) * width
}

/** All writes participate in the monitor checkpoint transaction. */
export class OutlierHistory {
  constructor(private readonly connection: DatabaseConnection) {}

  private get db() {
    return this.connection.db
  }

  configure(settings: TransferModelSettings | undefined, best: number) {
    const revision = settings
      ? createHash("sha256")
          .update(JSON.stringify(["native-dot-v1", settings]))
          .digest("hex")
      : "disabled"
    const lastWindow = this.db
      .select({ end: outlierWindows.end })
      .from(outlierWindows)
      .orderBy(desc(outlierWindows.start))
      .limit(1)
      .get()
    // A restart on a shorter fork must never replace a policy already used for scoring.
    const effectiveBest = Math.max(best, lastWindow?.end ?? 0)
    const latest = this.db
      .select()
      .from(outlierPolicies)
      .orderBy(desc(outlierPolicies.start))
      .limit(1)
      .get()
    if (latest?.revision === revision || (!latest && !settings)) return
    // A configuration superseded before its activation has never been used to score.
    if (latest && latest.start > effectiveBest)
      this.db
        .delete(outlierPolicies)
        .where(eq(outlierPolicies.start, latest.start))
        .run()
    const active = this.policyAt(effectiveBest)
    if (active?.revision === revision || (!active && !settings)) return
    const after = active?.settings
      ? windowEnd(effectiveBest, active.settings.windowBlocks)
      : effectiveBest
    const start = settings
      ? windowEnd(after, settings.windowBlocks) + 1
      : after + 1
    if (!Number.isSafeInteger(start))
      throw new Error("Transfer model activation height exhausted")
    this.db
      .insert(outlierPolicies)
      .values({ start, revision, settings: settings ?? null })
      .run()
  }

  record(
    scan: EventScan,
    transfers: readonly NativeTransfer[],
    active: ActiveState,
  ): EventReceipt[] {
    const policy = this.policyAt(scan.height)
    const settings = policy?.settings
    if (!settings || scan.height < this.retainedFrom(active.best.block.number))
      return []
    const current = active.best.block
    const start = windowStart(scan.height, settings.windowBlocks)
    const end = windowEnd(scan.height, settings.windowBlocks)
    let window = this.windowAt(scan.height)
    if (!window && scan.hash === current.hash) {
      const changesWithinWindow = this.db
        .select({ start: outlierPolicies.start })
        .from(outlierPolicies)
        .where(
          and(
            gt(outlierPolicies.start, scan.height),
            lte(outlierPolicies.start, end),
          ),
        )
        .limit(1)
        .get()
      // A width change can leave a partial old window. Its facts still train later models.
      if (!changesWithinWindow) {
        const first = this.db
          .select({ start: outlierPolicies.start })
          .from(outlierPolicies)
          .orderBy(asc(outlierPolicies.start))
          .limit(1)
          .get()
        window = this.db
          .insert(outlierWindows)
          .values({
            start,
            end,
            policy: policy.start,
            model: fitTransferModel(
              settings,
              policy.revision,
              start,
              active.finalized.number,
              first?.start ?? policy.start,
              (from, through) => this.finalizedFacts(from, through),
            ),
          })
          .returning()
          .get()
      }
    }
    const model = window?.model
    const size = model && "baseline" in model ? model.size : undefined
    const findings: OutlierBlock["findings"] = []
    if (model && "baseline" in model && size) {
      for (const transfer of transfers) {
        if (exceeds(transfer.amount, size))
          findings.push({
            live: scan.live,
            outlier: {
              kind: "transfer-size",
              scoringStart: start,
              baseline: model.baseline,
              transfer,
              size,
            },
          })
      }
    }
    const block = this.db
      .insert(outlierBlocks)
      .values({
        hash: scan.hash,
        height: scan.height,
        branch: scan.branch,
        facts: transferFacts(transfers),
        findings,
        burstEvaluated: false,
      })
      .onConflictDoNothing()
      .returning()
      .get()
    if (!block) return []
    const burst = window && this.burst(window, current.hash)
    return [...receipts(block), ...(burst ? [burst] : [])]
  }

  branches(changes: readonly EventBranch[], best: Hex): EventReceipt[] {
    const found: EventReceipt[] = []
    const affected = new Map<number, Window>()
    for (const { hash, branch } of changes) {
      const block = this.db
        .update(outlierBlocks)
        .set({ branch })
        .where(eq(outlierBlocks.hash, hash))
        .returning()
        .get()
      if (!block) continue
      found.push(...receipts(block))
      if (branch !== "orphaned") {
        const window = this.windowAt(block.height)
        if (window) affected.set(window.start, window)
      }
    }
    for (const window of affected.values()) {
      const burst = this.burst(window, best)
      if (burst) found.push(burst)
    }
    return found
  }

  prune(best: number, finalized: number, limit: number) {
    const before = this.retainedFrom(best)
    if (before <= 1) return false
    const blocks = this.connection.native.run(
      `DELETE FROM outlier_blocks WHERE hash IN (
        SELECT hash FROM outlier_blocks WHERE height < ?1
          AND (height <= ?2 OR findings = '[]') ORDER BY height LIMIT ?3)`,
      [before, finalized, limit],
    )
    // A shorter replacement branch must reuse the same model while the window can still fork.
    const windows = this.connection.native.run(
      "DELETE FROM outlier_windows WHERE start IN (SELECT start FROM outlier_windows WHERE end < ?1 AND end <= ?2 ORDER BY start LIMIT ?3)",
      [before, finalized, limit],
    )
    return blocks.changes === limit || windows.changes === limit
  }

  private policyAt(height: number) {
    return this.db
      .select()
      .from(outlierPolicies)
      .where(lte(outlierPolicies.start, height))
      .orderBy(desc(outlierPolicies.start))
      .limit(1)
      .get()
  }

  private retainedFrom(best: number) {
    const policies = this.db
      .select()
      .from(outlierPolicies)
      .orderBy(desc(outlierPolicies.start))
      .limit(2)
      .all()
    let horizon = 0
    for (const { settings } of policies) {
      if (settings)
        horizon = Math.max(
          horizon,
          settings.windowBlocks * (settings.trainingWindows + 1) +
            settings.maxTrainingLagBlocks,
        )
    }
    return Math.max(1, best - horizon + 1)
  }

  private windowAt(height: number) {
    const window = this.db
      .select()
      .from(outlierWindows)
      .where(lte(outlierWindows.start, height))
      .orderBy(desc(outlierWindows.start))
      .limit(1)
      .get()
    return window && window.end >= height ? window : undefined
  }

  private finalizedFacts(start: number, end: number): BlockFacts[] {
    return this.db
      .select({
        hash: outlierBlocks.hash,
        number: outlierBlocks.height,
        facts: outlierBlocks.facts,
      })
      .from(outlierBlocks)
      .where(
        and(
          between(outlierBlocks.height, start, end),
          eq(outlierBlocks.branch, "finalized"),
        ),
      )
      .orderBy(asc(outlierBlocks.height))
      .all()
      .map(({ facts, ...block }) => ({ ...facts, ...block }))
  }

  private burst(window: Window, best: Hex): EventReceipt | undefined {
    const model = window.model
    if (!("baseline" in model) || !model.burst) return
    const closing = this.db
      .select()
      .from(outlierBlocks)
      .where(and(eq(outlierBlocks.height, window.end), onSelectedBranch))
      .get()
    if (!closing || closing.burstEvaluated) return
    const rows = this.db
      .select({
        number: outlierBlocks.height,
        count: sql<number>`json_extract(${outlierBlocks.facts}, '$.count')`,
        volume: sql<string>`json_extract(${outlierBlocks.facts}, '$.volume')`,
      })
      .from(outlierBlocks)
      .where(
        and(
          between(outlierBlocks.height, window.start, window.end),
          onSelectedBranch,
        ),
      )
      .orderBy(asc(outlierBlocks.height))
      .all()
    if (!completeRange(rows, window.start, window.end)) return
    const totals = windowTotals(rows)
    const { count, volume } = model.burst
    const outlier: TransferOutlier = {
      kind: "transfer-burst",
      scoringStart: window.start,
      baseline: model.baseline,
      count: { ...count, value: totals.count },
      volume: { ...volume, value: totals.volume },
    }
    const match = exceeds(totals.count, count) || exceeds(totals.volume, volume)
    const live = best === closing.hash
    this.db
      .update(outlierBlocks)
      .set({
        burstEvaluated: true,
        findings: match
          ? [...closing.findings, { outlier, live }]
          : closing.findings,
      })
      .where(eq(outlierBlocks.hash, closing.hash))
      .run()
    if (match)
      return {
        outlier,
        live,
        branch: closing.branch,
        source: { hash: closing.hash, number: closing.height },
      }
  }
}
