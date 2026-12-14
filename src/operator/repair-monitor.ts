import { Database } from "bun:sqlite"
import { existsSync, linkSync, renameSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { setImmediate as yieldTurn } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { eq } from "drizzle-orm"
import { TargetAncestry } from "../chain/ancestry.ts"
import { openStateSource } from "../chain/client.ts"
import { type Config, monitorConfig } from "../config.ts"
import { monitorPayload } from "../core/observations.ts"
import { decodeMonitorReceipt } from "../core/protocol.ts"
import { handleResult } from "../core/rules.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import {
  latestMonitorReceipt,
  openCoreDatabase,
} from "../db/core-repository.ts"
import { monitorFinality } from "../db/core-schema.ts"
import type { OutboxCursor } from "../db/outbox.ts"
import {
  openStateRepository,
  type StateRepository,
} from "../db/state-repository.ts"
import { canResumeMonitor } from "../db/state-types.ts"
import { loadInvariants } from "../invariants/definition.ts"
import { activateFinalizedRepair } from "../monitor/checkpoint.ts"
import { InvariantRegistry } from "../runtime/registry.ts"
import type { Hex } from "../types.ts"

async function* pendingReceipts(repo: StateRepository, signal: AbortSignal) {
  let cursor: OutboxCursor | undefined
  for (;;) {
    signal.throwIfAborted()
    const rows = repo.outbox.pending(32, cursor)
    if (!rows.length) return
    for (const row of rows) {
      signal.throwIfAborted()
      yield decodeMonitorReceipt(row.frame, repo.genesis)
    }
    cursor = rows.at(-1)
    await yieldTurn(undefined, { signal })
  }
}

function verifyQuiescent(path: string) {
  if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`))
    throw new Error(
      "Monitor SQLite sidecars are still present. Close all database users before installing the repair.",
    )
}

/** Detach the stopped database from its WAL before moving the file. */
function detachWal(path: string) {
  {
    using db = new Database(path, { readwrite: true })
    const mode = db
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE")
      .get()
    if (mode?.journal_mode !== "delete")
      throw new Error("Could not detach monitor database from its WAL")
  }
  if (existsSync(`${path}-wal`))
    throw new Error("Monitor WAL remains after checkpoint")
  rmSync(`${path}-shm`, { force: true })
}

function hasMatchingBackup(path: string, backup: string) {
  const saved = statSync(backup, { throwIfNoEntry: false })
  if (!saved) return false
  const old = statSync(path)
  if (old.ino !== saved.ino || old.dev !== saved.dev)
    throw new Error(
      "Remove or archive the previous monitor repair backup before installing",
    )
  return true
}

function install(staged: string, path: string, backup: string) {
  verifyQuiescent(staged)
  verifyQuiescent(path)
  if (existsSync(path) && !hasMatchingBackup(path, backup))
    linkSync(path, backup)
  renameSync(staged, path)
}

async function rebuild(
  core: DatabaseConnection,
  config: ReturnType<typeof monitorConfig>,
  repo: StateRepository,
  sequenceFloor: number,
  signal: AbortSignal,
) {
  const { genesis } = repo
  const bound = core.db
    .select()
    .from(monitorFinality)
    .where(eq(monitorFinality.genesis, genesis))
    .get()
  if (!bound)
    throw new Error("No recorded monitor finality. Restore a paired backup.")
  const registry = new InvariantRegistry(await loadInvariants(config))
  const source = await openStateSource(
    {
      expectedGenesisHash: genesis,
      endpoint: config.rpc,
      requestTimeoutMs: config.connectionTimeoutMs,
      startupTimeoutMs: config.connectionTimeoutMs,
    },
    signal,
  )
  try {
    return await source.withBlock(
      source.getFinalizedHead().hash,
      signal,
      async (pin) => {
        const { block } = pin
        const ancestry = new TargetAncestry(block, source, pin.signal)
        if (!(await ancestry.contains(bound)))
          throw new Error(
            "RPC finality is behind or conflicts with the recorded monitor boundary",
          )
        const candidates = core.native
          .query<
            { id: string; hash: Hex; number: number },
            [Hex, number, number]
          >(`SELECT id, block_hash AS hash, block_number AS number FROM observations
        WHERE genesis=?1 AND script_state IS NULL AND orphaned=0
          AND json_extract(payload,'$.kind')='result'
          AND (block_number>?2 OR sequence>?3)
        ORDER BY block_number DESC, sequence DESC, id`)
          .iterate(genesis, bound.number, bound.sequence)
        const orphaned = []
        for (const candidate of candidates) {
          if (candidate.number > block.number)
            throw new Error(
              "Wait for finality to cover the newest stored monitor result",
            )
          if (!(await ancestry.contains(candidate))) orphaned.push(candidate)
        }
        return activateFinalizedRepair(repo, pin, registry, {
          sequenceFloor,
          orphaned,
        })
      },
    )
  } finally {
    source.close()
  }
}

/** Use only with a stopped copy of the data directory, as with paired restore. */
export async function repairMonitor(
  config: Config,
  genesis: Hex,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const chain = config.chains.find((entry) => entry.genesis === genesis)
  if (!chain?.monitor) throw new Error("Select a configured monitor genesis")
  if (chain.monitor.largeTransfers || chain.monitor.balanceOutliers)
    throw new Error(
      "Transfer or balance outlier monitoring requires a paired backup restore",
    )
  const projected = monitorConfig(config, chain)
  const path = projected.statePath
  const staged = `${path}.repair`
  const backup = `${path}.before-repair`
  const corePath = join(config.dataDirectory, "agent.sqlite")
  if (!existsSync(corePath))
    throw new Error("Repair requires the surviving core database")
  const core = openCoreDatabase(corePath)
  try {
    if (
      core.native
        .query(
          "SELECT 1 FROM observations WHERE genesis=? AND json_extract(payload,'$.kind')='event' LIMIT 1",
        )
        .get(genesis)
    )
      throw new Error(
        "Transfer or balance outlier monitoring requires a paired backup restore",
      )
    const latest = latestMonitorReceipt(core, genesis)
    if (!latest) throw new Error("No monitor receipts require repair")
    let replacedSequence = 0
    if (existsSync(path)) {
      const old = openStateRepository(path, genesis)
      try {
        const { active, sequence } = old.readCheckpoint()
        replacedSequence = sequence
        if (
          active &&
          canResumeMonitor({ sequence, block: active.best.block }, latest)
        )
          throw new Error(
            "The monitor checkpoint can use normal restart and outbox replay",
          )
        const accepted = core.native.query<{ payload: string }, [Hex, string]>(
          "SELECT payload FROM observations WHERE genesis=? AND id=? AND script_state IS NULL",
        )
        for await (const frame of pendingReceipts(old, signal)) {
          const stored = accepted.get(genesis, frame.id)
          if (
            !stored ||
            !isDeepStrictEqual(
              JSON.parse(stored.payload),
              monitorPayload(frame),
            )
          )
            throw new Error(
              "Older monitor has unmatched outbox receipts. Restore a paired backup.",
            )
        }
      } finally {
        old.close()
      }
      // A previous backup can block installation. Check before replaying receipts.
      hasMatchingBackup(path, backup)
      detachWal(path)
    }
    const repo = openStateRepository(staged, genesis)
    try {
      let prepared = repo.readCheckpoint()
      if (!prepared.active) {
        const max =
          core.native
            .query<{ sequence: number }, [Hex]>(
              "SELECT max(sequence) AS sequence FROM observations WHERE genesis=?",
            )
            .get(genesis)?.sequence ?? 0
        prepared = await rebuild(
          core,
          projected,
          repo,
          Math.max(replacedSequence, max),
          signal,
        )
      }
      const { active, sequence } = prepared
      if (
        !active ||
        sequence <= replacedSequence ||
        !canResumeMonitor({ sequence, block: active.best.block }, latest)
      ) {
        throw new Error("Staged repair and surviving core receipts differ")
      }
      const { block } = active.best
      for await (const frame of pendingReceipts(repo, signal)) {
        if (
          frame.kind !== "correction" ||
          frame.sequence !== sequence ||
          frame.block.hash !== block.hash ||
          frame.block.number !== block.number
        )
          throw new Error("Unexpected repair receipt")
        handleResult(core, config, frame)
        repo.outbox.acknowledge(frame.id)
      }
    } finally {
      repo.close()
    }
    detachWal(staged)
    signal.throwIfAborted()
    install(staged, path, backup)
  } finally {
    core.close()
  }
}
