import { createHash } from "node:crypto"
import {
  and,
  asc,
  between,
  desc,
  eq,
  gt,
  inArray,
  lte,
  ne,
  sql,
} from "drizzle-orm"
import type { AccountBalanceChanges } from "../chain/account-balances.ts"
import type { BalanceOutlier, EventEvidence } from "../chain/event-evidence.ts"
import {
  type BalancePolicy,
  type BlockFacts,
  completeRange,
  exceedsBurst,
  fitOutlierModel,
  type OutlierModelSettings,
  outlierFacts,
  windowStart,
  windowTotals,
} from "../statistics/outliers.ts"
import { exceeds } from "../statistics/percentiles.ts"
import type { Hex } from "../types.ts"
import type { DatabaseConnection } from "./connection.ts"
import type { EventBranch } from "./event-history.ts"
import {
  outlierBlocks,
  outlierPolicies,
  outlierWindows,
} from "./monitor-schema.ts"
import type { ActiveState } from "./state-types.ts"

type OutlierBlock = typeof outlierBlocks.$inferSelect
type EnabledPolicy = {
  start: number
  revision: string
  settings: OutlierModelSettings
}
type Window = typeof outlierWindows.$inferSelect
export type EventReceipt = EventEvidence & { live: boolean }
const findingColumns = {
  hash: outlierBlocks.hash,
  height: outlierBlocks.height,
  branch: outlierBlocks.branch,
  findings: outlierBlocks.findings,
}
const onSelectedBranch = inArray(outlierBlocks.branch, [
  "selected",
  "finalized",
])

function receipt(
  { hash, height, branch }: Pick<OutlierBlock, "hash" | "height" | "branch">,
  finding: OutlierBlock["findings"][number],
): EventReceipt {
  return { source: { hash, number: height }, branch, ...finding }
}

function receipts(
  block: Pick<OutlierBlock, keyof typeof findingColumns>,
): EventReceipt[] {
  return block.findings.map((finding) => receipt(block, finding))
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

  configure(settings: BalancePolicy | undefined, best: number) {
    const revision = settings
      ? createHash("sha256").update(JSON.stringify(settings)).digest("hex")
      : "disabled"
    let active = this.db
      .select()
      .from(outlierPolicies)
      .orderBy(desc(outlierPolicies.start))
      .limit(1)
      .get()
    if (active?.revision === revision || (!active && !settings)) return
    const lastWindow = this.db
      .select({ end: outlierWindows.end })
      .from(outlierWindows)
      .orderBy(desc(outlierWindows.start))
      .limit(1)
      .get()
    // A restart on a shorter fork must never replace a policy already used for scoring.
    const latestSample = this.db
      .select({ height: outlierBlocks.height })
      .from(outlierBlocks)
      .orderBy(desc(outlierBlocks.height))
      .limit(1)
      .get()
    const effectiveBest = Math.max(
      best,
      lastWindow?.end ?? 0,
      latestSample?.height ?? 0,
    )
    // A configuration superseded before its activation has never been used to score.
    if (active && active.start > effectiveBest) {
      this.db
        .delete(outlierPolicies)
        .where(eq(outlierPolicies.start, active.start))
        .run()
      active = this.policyAt(effectiveBest)
      if (active?.revision === revision || (!active && !settings)) return
    }
    const after =
      active?.settings && "windowBlocks" in active.settings
        ? windowEnd(effectiveBest, active.settings.windowBlocks)
        : effectiveBest
    const start =
      settings && "windowBlocks" in settings
        ? windowEnd(after, settings.windowBlocks) + 1
        : after + 1
    if (!Number.isSafeInteger(start))
      throw new Error("Outlier model activation height exhausted")
    this.db
      .insert(outlierPolicies)
      .values({ start, revision, settings: settings ?? null })
      .run()
  }

  provisional(after: number) {
    return this.db
      .select({
        hash: outlierBlocks.hash,
        number: outlierBlocks.height,
        branch: outlierBlocks.branch,
      })
      .from(outlierBlocks)
      .where(
        and(
          inArray(outlierBlocks.branch, ["selected", "orphaned"]),
          gt(outlierBlocks.height, after),
        ),
      )
      .all()
  }

  record(balances: AccountBalanceChanges, active: ActiveState): EventReceipt[] {
    const { hash, number: height } = active.best.block
    const finalized = active.finalized.number
    const policy = this.policyAt(height)
    const settings = policy?.settings
    if (!settings) return []
    let window: Window | undefined
    let minimum: bigint | undefined
    if ("minimumDecrease" in settings)
      minimum = BigInt(settings.minimumDecrease)
    else
      window =
        this.windowAt(height) ??
        this.freezeWindow(height, finalized, { ...policy, settings })
    const findings: OutlierBlock["findings"] = []
    const deltas: bigint[] = []
    const model =
      window && "baseline" in window.model ? window.model : undefined
    for (const [account, { before, after }] of balances) {
      const delta = after - before
      deltas.push(delta)
      if (minimum !== undefined && -delta >= minimum)
        findings.push({
          live: true,
          outlier: {
            kind: "balance-decrease",
            account,
            before: before.toString(),
            after: after.toString(),
            minimum: minimum.toString(),
          },
        })
      if (
        window &&
        model?.size &&
        exceeds(delta < 0n ? -delta : delta, model.size)
      )
        findings.push({
          live: true,
          outlier: {
            kind: "balance-change",
            scoringStart: window.start,
            baseline: model.baseline,
            account,
            before: before.toString(),
            after: after.toString(),
            size: model.size,
          },
        })
    }
    const block: OutlierBlock = {
      hash,
      height,
      branch: height <= finalized ? "finalized" : "selected",
      facts: outlierFacts(deltas),
      findings,
      burstEvaluated: false,
    }
    const inserted = this.db
      .insert(outlierBlocks)
      .values(block)
      .onConflictDoNothing()
      .returning({ hash: outlierBlocks.hash })
      .get()
    if (!inserted) return []
    const burst = window && this.burst(window, hash)
    return [...receipts(block), ...(burst ? [burst] : [])]
  }

  branches(changes: readonly EventBranch[], best: Hex): EventReceipt[] {
    const found: EventReceipt[] = []
    const affected = new Map<number, Window>()
    for (const { hash, branch } of changes) {
      const block = this.db
        .update(outlierBlocks)
        .set({ branch })
        .where(
          and(eq(outlierBlocks.hash, hash), ne(outlierBlocks.branch, branch)),
        )
        .returning(findingColumns)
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
      if (settings && "minimumDecrease" in settings)
        horizon = Math.max(horizon, 100)
      else if (settings)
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

  private freezeWindow(
    height: number,
    finalized: number,
    policy: EnabledPolicy,
  ): Window | undefined {
    const { settings } = policy
    const start = windowStart(height, settings.windowBlocks)
    const end = windowEnd(height, settings.windowBlocks)
    const changesWithinWindow = this.db
      .select({ start: outlierPolicies.start })
      .from(outlierPolicies)
      .where(
        and(gt(outlierPolicies.start, height), lte(outlierPolicies.start, end)),
      )
      .limit(1)
      .get()
    // Facts from a partial window at a width change can still train later models.
    if (changesWithinWindow) return
    const first = this.db
      .select({ start: outlierPolicies.start })
      .from(outlierPolicies)
      .orderBy(asc(outlierPolicies.start))
      .limit(1)
      .get()
    const window = {
      start,
      end,
      policy: policy.start,
      model: fitOutlierModel(
        settings,
        policy.revision,
        start,
        finalized,
        first?.start ?? policy.start,
        (from, through) => this.finalizedFacts(from, through),
      ),
    }
    this.db.insert(outlierWindows).values(window).run()
    return window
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
      .select(findingColumns)
      .from(outlierBlocks)
      .where(
        and(
          eq(outlierBlocks.height, window.end),
          eq(outlierBlocks.burstEvaluated, false),
          onSelectedBranch,
        ),
      )
      .get()
    if (!closing) return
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
    const outlier: BalanceOutlier = {
      kind: "balance-burst",
      scoringStart: window.start,
      baseline: model.baseline,
      count: { ...count, value: totals.count },
      decreases: { ...volume, value: totals.volume },
    }
    const match = exceedsBurst(totals, model.burst)
    const live = best === closing.hash
    this.db
      .update(outlierBlocks)
      .set({
        burstEvaluated: true,
        ...(match && { findings: [...closing.findings, { outlier, live }] }),
      })
      .where(eq(outlierBlocks.hash, closing.hash))
      .run()
    if (match) return receipt(closing, { outlier, live })
  }
}
