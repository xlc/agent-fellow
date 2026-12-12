import { Database } from "bun:sqlite"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { bytes, toHex } from "../src/chain/rpc.ts"
import type { Hex } from "../src/chain/source.ts"
import { loadConfig } from "../src/config.ts"
import type { DurableFrame } from "../src/core/protocol.ts"
import { encodeAddress } from "../src/db/bytes.ts"
import type { HeadContext } from "../src/db/state-types.ts"
import { formatOperatorStatus, operatorStatus } from "../src/operator/status.ts"
import { hashSchema, idSchema } from "../src/types.ts"

type Selection = {
  key?: string
  prefix?: string
  child?: string
  result?: { genesis: Hex; id: string }
  limit: number
}

function cachedRows(
  db: Database,
  generation: string | null,
  options: Selection,
) {
  const { key, prefix, child, limit } = options
  const search = bytes(key ?? prefix)
  const childTrie = child === undefined ? null : bytes(child)
  const [trie, start] = encodeAddress({ childTrie, key: search })
  const predicate = key === undefined ? "key >= ?3" : "key = ?3"
  const found = db
    .query<
      { key: Uint8Array; value: Uint8Array },
      [string | null, Uint8Array, Uint8Array, number]
    >(
      `SELECT key,value FROM raw_storage WHERE generation = ?1 AND trie = ?2 AND ${predicate} ORDER BY key LIMIT ?4`,
    )
    .iterate(generation, trie, start, limit + 1)
  const rows = []
  for (const row of found) {
    const hex = toHex(row.key)
    if (!hex.startsWith(search)) break
    if (rows.length === limit) return { childTrie, rows, truncated: true }
    rows.push({ key: hex, value: toHex(row.value) })
  }
  return { childTrie, rows, truncated: false }
}

export function inspectState(path: string, options: Selection) {
  const { key, prefix, child, limit, result } = options
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Use a row limit between 1 and 1000")
  if (key !== undefined && prefix !== undefined)
    throw new Error("Select one key or one prefix")
  const readRaw = key !== undefined || prefix !== undefined
  if (child !== undefined && !readRaw)
    throw new Error("Select a key or prefix for the child trie")
  if (result && readRaw) throw new Error("Select a result or cached storage")
  const db = new Database(path, { readonly: true, strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 2000")
    return db.transaction(() => {
      const tables = new Set(
        db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_schema WHERE type='table'",
          )
          .all()
          .map((row) => row.name),
      )
      if (tables.has("monitor_checkpoint")) {
        if (result)
          throw new Error("Select the core database to inspect a result")
        const checkpoint = db
          .query<
            {
              genesis: Hex
              generation: string | null
              best: string | null
              finalized: string | null
              sequence: number
            },
            []
          >(
            "SELECT genesis,generation,best,finalized,sequence FROM monitor_checkpoint WHERE singleton=1",
          )
          .get()
        if (!checkpoint) throw new Error("Missing monitor checkpoint")
        const best: HeadContext | null =
          checkpoint.best && JSON.parse(checkpoint.best)
        const pending = db
          .query(
            "SELECT id,sequence, json_extract(CAST(frame AS TEXT),'$.block.hash') AS blockHash FROM result_outbox ORDER BY sequence,ordinal LIMIT ?",
          )
          .all(limit)
        return {
          database: "monitor",
          ...checkpoint,
          best: best?.block ?? null,
          finalized: checkpoint.finalized && JSON.parse(checkpoint.finalized),
          pending,
          ...(readRaw
            ? { cached: cachedRows(db, checkpoint.generation, options) }
            : {}),
        }
      }
      if (!tables.has("observations"))
        throw new Error("Unrecognized agent-fellow database")
      if (readRaw)
        throw new Error("Select a monitor database to inspect cached storage")
      if (result) {
        const row = db
          .query<{ payload: string; orphaned: number }, [Hex, string]>(
            "SELECT payload, orphaned FROM observations WHERE genesis = ? AND id = ?",
          )
          .get(result.genesis, result.id)
        if (!row) throw new Error("Result not found for this chain")
        const frame: DurableFrame = JSON.parse(row.payload)
        if (frame.kind !== "result")
          throw new Error("Observation is a fork correction")
        return {
          database: "core",
          result: frame,
          orphaned: Boolean(row.orphaned),
        }
      }
      const observations = db
        .query(
          `SELECT genesis, id, sequence, block_hash AS blockHash, block_number AS blockNumber,
                  check_id AS checkId, orphaned, json_extract(payload, '$.kind') AS kind,
                  json_extract(payload, '$.outcome.kind') AS outcome,
                  json_extract(payload, '$.outcome.status') AS status
           FROM observations ORDER BY rowid DESC LIMIT ?`,
        )
        .all(limit)
      const governance = db
        .query<
          {
            id: string
            evidence: string
            destination: string
            status: string
            referendumIndex: number | null
            decision: string | null
          },
          [number]
        >(
          "SELECT id, evidence, destination, status, referendum_index AS referendumIndex, governance_decision AS decision FROM actions WHERE kind='pause' ORDER BY rowid DESC LIMIT ?",
        )
        .all(limit)
        .map((row) => ({
          ...row,
          decision:
            typeof row.decision === "string" ? JSON.parse(row.decision) : null,
        }))
      const governanceAttempts = db
        .query(
          `SELECT id, action_id AS actionId, status,
                coalesce(json_extract(request,'$.signed.genesis'),json_extract(request,'$.genesis')) AS genesis,
                coalesce(json_extract(request,'$.reservation.evidence'),json_extract(request,'$.evidence')) AS evidence,
                coalesce(json_extract(request,'$.signed.operation.kind'),json_extract(request,'$.operation.kind')) AS operation,
                json_extract(request,'$.signed.extrinsicHash') AS extrinsicHash,
                json_extract(receipt,'$.reason') AS unresolvedReason,
                json_extract(receipt,'$.block.hash') AS finalizedBlock
         FROM attempts WHERE signer_lane IS NOT NULL ORDER BY rowid DESC LIMIT ?`,
        )
        .all(limit)
      return { database: "core", observations, governance, governanceAttempts }
    })()
  } finally {
    db.close()
  }
}
if (import.meta.main) {
  const options = await yargs(hideBin(process.argv))
    .scriptName("inspect-state")
    .option("database", {
      type: "string",
      description: "Path to an existing monitor or core SQLite database",
    })
    .option("config", {
      type: "string",
      description: "Configuration for a read-only service status summary",
    })
    .option("genesis", {
      type: "string",
      description: "Chain for the service summary or result lookup",
    })
    .option("result", {
      type: "string",
      description: "Look up a result ID in the core database",
    })
    .option("json", {
      type: "boolean",
      description: "Print the service summary as JSON",
    })
    .conflicts("config", ["database", "key", "prefix", "child", "result"])
    .conflicts("result", ["key", "prefix", "child"])
    .implies("result", ["database", "genesis"])
    .implies("json", "config")
    .option("key", {
      type: "string",
      description: "Exact cached storage key in hex",
    })
    .option("prefix", {
      type: "string",
      description: "Cached storage key prefix in hex",
    })
    .option("child", {
      type: "string",
      description: "Child trie ID in hex (default: main trie)",
    })
    .option("limit", {
      type: "number",
      default: 50,
      description: "Maximum rows per list (1–1000)",
    })
    .strict()
    .help()
    .parseAsync()
  try {
    if (options.config) {
      const status = await operatorStatus(
        await loadConfig(options.config),
        options.genesis,
      )
      console.log(
        options.json
          ? JSON.stringify(status, null, 2)
          : formatOperatorStatus(status),
      )
    } else if (options.database) {
      const { child, genesis, key, limit, prefix, result } = options
      if (genesis !== undefined && result === undefined)
        throw new Error("Select --result or --config with --genesis")
      const selectedResult =
        result === undefined
          ? undefined
          : {
              genesis: hashSchema.parse(genesis),
              id: idSchema.parse(result),
            }
      const state = inspectState(options.database, {
        child,
        key,
        prefix,
        limit,
        result: selectedResult,
      })
      console.log(JSON.stringify(state, null, 2))
    } else {
      throw new Error("Select --database or --config")
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Inspection failed")
    process.exitCode = 1
  }
}
