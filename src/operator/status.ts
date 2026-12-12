import { type Database, SQLiteError } from "bun:sqlite"
import { join } from "node:path"
import type { BlockRef } from "../chain/source.ts"
import { type Config, type KnownIssue, monitorConfig } from "../config.ts"
import { findKnownIssue } from "../core/known-issues.ts"
import { readDatabaseSnapshot } from "../db/connection.ts"
import type { SyncEvent } from "../db/state-types.ts"
import { loadInvariants } from "../invariants/definition.ts"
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
    return readDatabaseSnapshot(path, (db) => {
      const present = db
        .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
        .get(table)
      return present ? read(db) : null
    })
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

function readMonitor(path: string, genesis: string) {
  return readSnapshot(path, "monitor_checkpoint", (db) => {
    const checkpoint = db
      .query<
        {
          genesis: string
          best: string | null
          finalized: string | null
          sequence: number
        },
        []
      >(
        "SELECT genesis,json_extract(best, '$.block') AS best,finalized,sequence FROM monitor_checkpoint WHERE singleton=1",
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
    return {
      best,
      finalized,
      sequence: checkpoint.sequence,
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
  if (!result || result.sequence < checkpoint.sequence) return "awaiting-core"
  if (result.sequence > checkpoint.sequence) return "core-ahead"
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
      CheckResult & { fingerprint: Hex | null },
      [string, string, string, string]
    >(
      `SELECT id, block_number AS blockNumber, block_hash AS blockHash, sequence, observed_at AS observedAt,
              json_extract(payload, '$.outcome.kind') AS outcome,
              json_extract(payload, '$.outcome.status') AS status,
              json_extract(payload, '$.outcome.fingerprint') AS fingerprint
       FROM observations WHERE genesis=?1 AND check_id=?2 AND revision=?3 AND orphaned=0
         AND ((?4='monitor' AND script_state IS NULL) OR (?4='script' AND script_state IN ('provisional','settled')))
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
          if (row) {
            const { fingerprint, ...summary } = row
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
    for (const check of chain.checks) {
      const result = check.result
      const outcome = result?.status ?? result?.outcome ?? "No committed result"
      const suppression = check.suppressedBy
        ? ` · suppressed by ${check.suppressedBy}`
        : ""
      const evidence =
        result?.status === "warning" || result?.status === "error"
          ? ` · result ${result.id}`
          : ""
      const age =
        check.ageMs === null
          ? ""
          : check.ageMs < 0
            ? " · timestamp is ahead of the local clock"
            : ` · ${Math.floor(check.ageMs / 1000)}s old`
      const qualifiers = [
        check.stale && "stale",
        check.checkpointState && checkpointLabels[check.checkpointState],
      ].filter(Boolean)
      lines.push(
        `  ${check.id} (${check.revision}) — ${outcome}${suppression}${evidence}${age}${qualifiers.length ? ` · ${qualifiers.join(", ")}` : ""}`,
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
