import { type Database, SQLiteError } from "bun:sqlite"
import { join } from "node:path"
import type { BlockRef } from "../chain/source.ts"
import { type Config, type KnownIssue, monitorConfig } from "../config.ts"
import { findKnownIssue } from "../core/known-issues.ts"
import { hasTable, readDatabaseSnapshot } from "../db/connection.ts"
import type { SyncEvent } from "../db/state-types.ts"
import { loadInvariants } from "../invariants/definition.ts"
import {
  type ModelSnapshot,
  recentBalanceBlocks,
} from "../statistics/outliers.ts"
import { type CheckOutcome, type Hex, hashSchema } from "../types.ts"

type CheckResult = {
  id: string
  blockNumber: number
  blockHash: Hex
  sequence: number
  observedAt: number
  outcome: CheckOutcome["kind"]
  status: KnownIssue["status"] | "ok" | null
}

type Delivery = {
  id: string
  providerId: string | null
  destination: string
  status: string
  nextAttemptAt: number | null
}

function readSnapshot<T>(
  path: string,
  table: string,
  read: (db: Database) => T,
) {
  try {
    return readDatabaseSnapshot(path, (db) =>
      hasTable(db, table) ? read(db) : null,
    )
  } catch (error) {
    // The service may still be creating the database or initializing WAL.
    if (
      error instanceof SQLiteError &&
      (error.code === "SQLITE_CANTOPEN" || error.code === "SQLITE_BUSY")
    )
      return null
    throw error
  }
}

function readTransferCoverage(db: Database, best: BlockRef | null) {
  const progress = db
    .query<{ active: number; start: number; through: number }, []>(
      "SELECT active,start,through FROM event_progress WHERE singleton=1",
    )
    .get()
  if (!progress || !best) return
  let through = progress.through
  let oldestGap = db
    .query<{ height: number; reason: string }, [number]>(
      "SELECT height, error AS reason FROM event_gaps WHERE height>=? ORDER BY height LIMIT 1",
    )
    .get(progress.start)
  if (oldestGap) through = oldestGap.height - 1
  else if (progress.active && through < best.number) {
    // Merge the two indexed ranges so iteration can stop at the first gap.
    const scans = db.query<
      { height: number; error: string | null },
      [number, number]
    >(
      `SELECT height, error FROM event_scans WHERE branch='finalized' AND height BETWEEN ?1 AND ?2
       UNION ALL
       SELECT height, error FROM event_scans WHERE branch='selected' AND height BETWEEN ?1 AND ?2
       ORDER BY height`,
    )
    let reason = "pending"
    for (const { height, error } of scans.iterate(through + 1, best.number)) {
      if (height !== through + 1) break
      if (error !== null) {
        reason = error
        break
      }
      through = height
    }
    if (through < best.number) oldestGap = { height: through + 1, reason }
  }
  const recentFrom = Math.max(0, best.number - 99)
  const recent = db
    .query<{ matches: number; recovered: number }, [number, number]>(
      `SELECT coalesce(sum(json_array_length(matches)),0) AS matches,
      coalesce(sum(CASE WHEN live=0 THEN json_array_length(matches) ELSE 0 END),0) AS recovered
     FROM event_scans WHERE height BETWEEN ?1 AND ?2 AND branch IN ('selected','finalized')`,
    )
    .get(recentFrom, best.number)
  return {
    active: Boolean(progress.active),
    start: progress.start,
    through: through >= progress.start ? through : null,
    oldestGap,
    recentFrom,
    matches: recent?.matches ?? 0,
    recovered: recent?.recovered ?? 0,
  }
}

function readOutlierStatus(
  db: Database,
  best: BlockRef | null,
  balanceLayout: string | null,
) {
  if (!best || !hasTable(db, "outlier_windows")) return
  const row = db
    .query<
      {
        start: number
        end: number
        model: string
        sizePercentile: string | null
      },
      [number]
    >(
      `SELECT w.start,w.end,w.model,json_extract(p.settings,'$.sizePercentile') AS sizePercentile
       FROM outlier_windows w JOIN outlier_policies p ON p.start=w.policy
       WHERE w.start<=?1 AND w.end>=?1 ORDER BY w.start DESC LIMIT 1`,
    )
    .get(best.number)
  const counts = db
    .query<
      { detector: string; branch: string; count: number },
      [number, number]
    >(
      `SELECT json_extract(f.value,'$.outlier.kind') AS detector,b.branch,count(*) AS count
     FROM outlier_blocks b JOIN json_each(b.findings) f
     WHERE b.height BETWEEN ?1 AND ?2 GROUP BY detector,b.branch ORDER BY detector,b.branch`,
    )
    .all(Math.max(1, best.number - recentBalanceBlocks + 1), best.number)
  const head = db
    .query<
      { enabled: number; sampled: number; minimumDecrease: string | null },
      [number, string]
    >(
      `SELECT settings IS NOT NULL AS enabled,
         json_extract(settings,'$.minimumDecrease') AS minimumDecrease,
         EXISTS(SELECT 1 FROM outlier_blocks WHERE hash=?2) AS sampled
       FROM outlier_policies WHERE start<=?1 ORDER BY start DESC LIMIT 1`,
    )
    .get(best.number, best.hash)
  const coverage = !balanceLayout
    ? "unsupported"
    : head?.sampled
      ? "sampled"
      : head?.enabled
        ? "gap"
        : "waiting for policy activation"
  return {
    coverage,
    ...(head?.minimumDecrease && { minimumDecrease: head.minimumDecrease }),
    window: row && { ...row, model: JSON.parse(row.model) as ModelSnapshot },
    counts,
  }
}

function readMonitor(path: string, genesis: string) {
  return readSnapshot(path, "monitor_checkpoint", (db) => {
    const checkpoint = db
      .query<
        {
          genesis: string
          best: string | null
          finalized: string | null
          balanceLayout: string | null
          sequence: number
          evaluationSequence: number
        },
        []
      >(
        "SELECT genesis,json_extract(best, '$.block') AS best,finalized,json_extract(best, '$.balanceLayout') AS balanceLayout,sequence,evaluation_sequence AS evaluationSequence FROM monitor_checkpoint WHERE singleton=1",
      )
      .get()
    if (!checkpoint) return null
    if (checkpoint.genesis !== genesis)
      throw new Error(
        "Monitor database genesis does not match the configuration",
      )
    const best: BlockRef | null = checkpoint.best && JSON.parse(checkpoint.best)
    const finalized: BlockRef | null =
      checkpoint.finalized && JSON.parse(checkpoint.finalized)
    const syncEvents = db
      .query<{ reason: string; from: string; to: string }, []>(
        "SELECT reason, from_block AS 'from', to_block AS 'to' FROM sync_events ORDER BY id DESC LIMIT 10",
      )
      .all()
      .map(
        ({ reason, from, to }): SyncEvent => ({
          reason,
          from: JSON.parse(from),
          to: JSON.parse(to),
        }),
      )
    const transferCoverage = readTransferCoverage(db, best)
    return {
      best,
      finalized,
      sequence: checkpoint.sequence,
      evaluationSequence: checkpoint.evaluationSequence,
      ...(transferCoverage && { transferCoverage }),
      ...(hasTable(db, "outlier_policies") &&
        Boolean(db.query("SELECT 1 FROM outlier_policies LIMIT 1").get()) && {
          outliers: readOutlierStatus(db, best, checkpoint.balanceLayout),
        }),
      pendingFrames:
        db
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM result_outbox",
          )
          .get()?.count ?? 0,
      syncEvents,
    }
  })
}

function compareCheckpoint(
  checkpoint: ReturnType<typeof readMonitor>,
  result: CheckResult | null,
  coreAvailable: boolean,
): keyof typeof checkpointLabels {
  if (!checkpoint?.best || !coreAvailable) return "unavailable"
  if (!result || result.sequence < checkpoint.evaluationSequence)
    return "awaiting-core"
  if (result.sequence > checkpoint.evaluationSequence) return "core-ahead"
  return result.blockHash === checkpoint.best.hash
    ? "aligned"
    : "different-block"
}

export async function operatorStatus(
  config: Config,
  genesis?: string,
  now?: number,
) {
  const selectedGenesis =
    genesis === undefined ? undefined : hashSchema.parse(genesis)
  const selected = config.chains.filter(
    (chain) =>
      selectedGenesis === undefined || chain.genesis === selectedGenesis,
  )
  if (selected.length === 0)
    throw new Error("Genesis is not in the configuration")
  const chains = await Promise.all(
    selected.map(async (chain) => {
      const monitor = chain.monitor && monitorConfig(config, chain)
      const invariants = monitor ? await loadInvariants(monitor) : []
      return {
        genesis: chain.genesis,
        label: chain.label,
        monitorEnabled: !!monitor,
        ...(chain.monitor?.largeTransfers && {
          transferMode: chain.monitor.largeTransfers.notificationId
            ? "routed"
            : "shadow",
        }),
        ...(chain.monitor?.balanceOutliers && {
          fixedDecrease:
            "minimumDecrease" in chain.monitor.balanceOutliers.model,
          outlierMode: chain.monitor.balanceOutliers.notificationId
            ? "routed"
            : "shadow",
        }),
        checkpoint: monitor
          ? readMonitor(monitor.statePath, chain.genesis)
          : null,
        checks: [
          ...invariants.map(
            ({ reference: { id }, definition: { revision } }) => ({
              id,
              revision,
              source: "monitor" as const,
            }),
          ),
          ...chain.checks.map(({ id, revision }) => ({
            id,
            revision,
            source: "script" as const,
          })),
        ],
      }
    }),
  )
  const asOf = now ?? Date.now()
  function summarize(db?: Database) {
    const latest = db?.query<
      CheckResult & { fingerprint: Hex | null; scriptState: string | null },
      [string, string, string, string]
    >(
      `SELECT id, block_number AS blockNumber, block_hash AS blockHash, sequence, observed_at AS observedAt,
              script_state AS scriptState,
              json_extract(payload, '$.outcome.kind') AS outcome,
              json_extract(payload, '$.outcome.status') AS status,
              json_extract(payload, '$.outcome.fingerprint') AS fingerprint
       FROM observations WHERE genesis=?1 AND check_id=?2 AND revision=?3 AND orphaned=0
         AND ((?4='monitor' AND script_state IS NULL) OR (?4='script' AND script_state IN ('provisional','settled','recheck')))
         AND json_extract(payload, '$.kind')='result'
       ORDER BY sequence DESC LIMIT 1`,
    )
    const pending = db?.query<Delivery, [string]>(
      `SELECT id, notification_provider_id AS providerId, destination, status, next_attempt_at AS nextAttemptAt
       FROM actions WHERE genesis=? AND kind IN ('notify','correction') AND status IN ('pending','running','unknown')
       ORDER BY (status='unknown') DESC, rowid LIMIT 50`,
    )
    const route = db?.query<
      { status: string },
      [string, string, string, string | null]
    >(
      `SELECT status FROM actions WHERE kind IN ('notify','correction')
         AND json_extract(intent, '$.notificationId')=?1 AND notification_provider_id=?2 AND destination=?3
         AND (?4 IS NULL OR genesis=?4) ORDER BY rowid DESC LIMIT 1`,
    )
    return {
      asOf,
      coreAvailable: db !== undefined,
      chains: chains.map(({ checks, ...chain }) => ({
        ...chain,
        checks: checks.map((check) => {
          const { id, revision, source } = check
          const row = latest?.get(chain.genesis, id, revision, source)
          let result: CheckResult | null = null
          let suppressedBy: string | null = null
          // Select the newest evidence before checking its branch verification state.
          if (row && row.scriptState !== "recheck") {
            const { fingerprint, scriptState: _scriptState, ...summary } = row
            result = summary
            const issue = findKnownIssue(config.knownIssues, {
              genesis: chain.genesis,
              checkId: id,
              revision,
              outcome: { kind: row.outcome, status: row.status, fingerprint },
            })
            if (issue?.fingerprint !== undefined) suppressedBy = issue.id
          }
          const ageMs = result ? asOf - result.observedAt : null
          return {
            ...check,
            result,
            suppressedBy,
            ageMs,
            stale: ageMs !== null && (ageMs < 0 || ageMs > config.freshnessMs),
            checkpointState:
              source === "monitor"
                ? compareCheckpoint(chain.checkpoint, result, db !== undefined)
                : null,
          }
        }),
        deliveries: pending?.all(chain.genesis) ?? [],
        ...(chain.checkpoint?.transferCoverage && {
          transferDeliveries:
            db
              ?.query<{ status: string; count: number }, [string, number]>(
                `SELECT actions.status,count(*) AS count FROM actions JOIN observations
            ON observations.genesis=actions.genesis AND observations.id=actions.evidence
           WHERE actions.genesis=?1 AND actions.incident_id IS NULL
             AND json_extract(observations.payload,'$.outlier.kind') IS NULL
             AND json_extract(observations.payload,'$.source.number')>=?2 GROUP BY actions.status ORDER BY actions.status`,
              )
              .all(
                chain.genesis,
                chain.checkpoint.transferCoverage.recentFrom,
              ) ?? [],
        }),
      })),
      notifications: config.notifications.map(
        ({ id, providerId, destination }) => ({
          id,
          providerId,
          destination,
          latestStatus:
            route?.get(id, providerId, destination, selectedGenesis ?? null)
              ?.status ?? null,
        }),
      ),
    }
  }
  return (
    readSnapshot(
      join(config.dataDirectory, "agent.sqlite"),
      "observations",
      summarize,
    ) ?? summarize()
  )
}

export function operatorResultsPending(
  status: Awaited<ReturnType<typeof operatorStatus>>,
) {
  return status.chains.some(
    ({ checks, checkpoint, monitorEnabled }) =>
      (monitorEnabled && (!checkpoint?.best || !status.coreAvailable)) ||
      checks.some(
        ({ result, stale, checkpointState }) =>
          !result ||
          stale ||
          (checkpointState !== null && checkpointState !== "aligned"),
      ),
  )
}

const checkpointLabels = {
  unavailable: "checkpoint or core database unavailable",
  "awaiting-core": "awaiting core receipt",
  "core-ahead": "core result ahead of sampled checkpoint",
  "different-block": "checkpoint and core disagree on block hash",
  aligned: "",
}

export function formatOperatorStatus(
  status: Awaited<ReturnType<typeof operatorStatus>>,
) {
  const lines: string[] = []
  if (!status.coreAvailable) lines.push("Core database snapshot unavailable")
  for (const chain of status.chains) {
    lines.push(`${chain.label} (${chain.genesis})`)
    const checkpoint = chain.checkpoint
    if (checkpoint?.best) {
      lines.push(
        `  Best #${checkpoint.best.number} ${checkpoint.best.hash} (sequence ${checkpoint.sequence})`,
      )
      if (checkpoint.finalized)
        lines.push(
          `  Finalized #${checkpoint.finalized.number} ${checkpoint.finalized.hash}`,
        )
      lines.push(`  Monitor outbox ${checkpoint.pendingFrames} frame(s)`)
      for (const { from, to, reason } of checkpoint.syncEvents)
        lines.push(`  Sync gap #${from.number} → #${to.number} (${reason})`)
    } else if (chain.monitorEnabled) {
      lines.push("  Waiting for the first monitor checkpoint")
    }
    const coverage = checkpoint?.transferCoverage
    if (coverage && (chain.transferMode || !chain.outlierMode)) {
      const mode = coverage.active
        ? (chain.transferMode ?? "active")
        : "disabled"
      lines.push(
        `  Large transfers (${mode}) — ${coverage.through == null ? "waiting for coverage" : `scanned through #${coverage.through}`}`,
      )
      if (coverage.oldestGap)
        lines.push(
          `  Transfer coverage gap #${coverage.oldestGap.height} (${coverage.oldestGap.reason})`,
        )
      const deliveries = chain.transferDeliveries
        ?.map(({ status, count }) => `${count} ${status}`)
        .join(", ")
      lines.push(
        `  Transfers since #${coverage.recentFrom}: ${coverage.matches} match(es), ${coverage.recovered} recovered${deliveries ? ` · deliveries ${deliveries}` : ""}`,
      )
    } else if (chain.transferMode)
      lines.push(
        `  Large transfers (${chain.transferMode}) — waiting for coverage`,
      )
    if (chain.outlierMode) {
      const stats = checkpoint?.outliers
      const window = stats?.window
      let scoring = chain.fixedDecrease
        ? "waiting for a covered transition"
        : "waiting for a scoring window"
      if (stats?.minimumDecrease)
        scoring = `minimum decrease ${stats.minimumDecrease} base units`
      if (window) scoring = `blocks #${window.start}–#${window.end}`
      lines.push(`  Balance outliers (${chain.outlierMode}) — ${scoring}`)
      if (window) {
        const model = window.model
        if ("reason" in model)
          lines.push(`  Baseline unavailable (${model.reason})`)
        else {
          lines.push(
            `  Baseline #${model.baseline.start}–#${model.baseline.end.number}`,
          )
          if (model.size)
            lines.push(
              `  Size cutoff ${model.size.cutoff} base units (${model.size.samples} account changes)`,
            )
          else if (window.sizePercentile)
            lines.push(
              "  Balance change magnitude unavailable (insufficient-tail)",
            )
          if (model.burst)
            lines.push(
              `  Burst cutoffs ${model.burst.count.cutoff} account changes and ${model.burst.volume.cutoff} base units in decreases (${model.burst.count.samples} windows)`,
            )
        }
      }
      if (stats && stats.coverage !== "sampled")
        lines.push(`  Best head balance coverage ${stats.coverage}`)
      for (const { detector, branch, count } of stats?.counts ?? [])
        lines.push(
          `  Retained recent ${detector} findings ${count} (${branch})`,
        )
    }
    for (const check of chain.checks) {
      const result = check.result
      const outcome = result?.status ?? result?.outcome ?? "No committed result"
      const age =
        check.ageMs === null
          ? ""
          : check.ageMs < 0
            ? "timestamp is ahead of the local clock"
            : `${Math.floor(check.ageMs / 1000)}s old`
      const qualifiers = [
        check.stale && "stale",
        check.checkpointState && checkpointLabels[check.checkpointState],
      ].filter(Boolean)
      lines.push(
        [
          `  ${check.id} (${check.revision}) — ${outcome}`,
          check.suppressedBy && `suppressed by ${check.suppressedBy}`,
          result &&
            (result.status === "warning" || result.status === "error") &&
            `result ${result.id}`,
          age,
          qualifiers.join(", "),
        ]
          .filter(Boolean)
          .join(" · "),
      )
    }
    for (const delivery of chain.deliveries)
      lines.push(
        `  Delivery ${delivery.id} — ${delivery.status === "unknown" ? "uncertain" : delivery.status} (${delivery.providerId ?? "unknown provider"}, ${delivery.destination})`,
      )
  }
  for (const route of status.notifications)
    lines.push(
      `Chat ${route.id} (${route.destination}) — ${route.latestStatus ?? "no recorded deliveries"}`,
    )
  return lines.join("\n")
}
