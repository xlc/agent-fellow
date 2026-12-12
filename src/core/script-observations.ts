import { setImmediate as yieldTurn } from "node:timers/promises"
import { and, desc, eq, sql } from "drizzle-orm"
import type { BlockRef, Hex, StateSource } from "../chain/source.ts"
import type { Config } from "../config.ts"
import type { DatabaseConnection } from "../db/connection.ts"
import { recordFrame } from "../db/core-repository.ts"
import { observations } from "../db/core-schema.ts"
import { TargetAncestry } from "../monitor/synchronizer.ts"
import type { CheckOutcome } from "../types.ts"
import { enqueueAlerts } from "./alerts.ts"
import { applyIncident } from "./incidents.ts"
import { PROTOCOL_VERSION, type ResultFrame } from "./protocol.ts"
import { handleResult } from "./rules.ts"

function nextSequence(core: DatabaseConnection, genesis: Hex, checkId: string) {
  const last =
    core.native
      .query<{ sequence: number }, [Hex, string]>(
        "SELECT sequence FROM observations WHERE genesis=? AND check_id=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(genesis, checkId)?.sequence ?? 0
  if (!Number.isSafeInteger(last + 1))
    throw new Error("Executable observation sequence exhausted")
  return last + 1
}

export function recordScriptResult(
  core: DatabaseConnection,
  genesis: Hex,
  checkId: string,
  revision: string,
  block: BlockRef,
  outcome: CheckOutcome,
  observedAt: number,
) {
  const id = crypto.randomUUID()
  recordFrame(
    core,
    {
      version: PROTOCOL_VERSION,
      kind: "result",
      id,
      genesis,
      checkId,
      revision,
      sequence: nextSequence(core, genesis, checkId),
      block: { hash: block.hash, number: block.number },
      runtime: null,
      branch: null,
      outcome,
      observedAt,
    },
    { scriptState: "pending" },
  )
  return id
}

// Keep the predicate identical to the partial index, including on bulk invalidation.
// SQLite does not infer this IN predicate from script_state='provisional' alone.
const activeScript = "script_state IN ('pending','recheck','provisional')"

/** Invalidate branch membership synchronously before dispatch on startup, a fork or session loss. */
export function invalidateScriptResults(
  core: DatabaseConnection,
  genesis?: Hex,
) {
  const update = `UPDATE observations SET script_state='recheck' WHERE ${activeScript} AND script_state='provisional'`
  if (genesis === undefined) core.native.run(update)
  else core.native.run(`${update} AND genesis=?`, [genesis])
}

export function hasScriptWork(core: DatabaseConnection, genesis: Hex) {
  return !!core.native
    .query(
      `SELECT 1 FROM observations WHERE genesis=? AND ${activeScript} LIMIT 1`,
    )
    .get(genesis)
}

function reportLatestScriptResults(
  core: DatabaseConnection,
  config: Config,
  genesis: Hex,
  report: (frame: ResultFrame) => void,
) {
  const chain = config.chains.find((chain) => chain.genesis === genesis)
  if (!chain?.checks.length) return
  const executable = new Set(chain.checks.map(({ id }) => id))
  const checks = new Set<string>()
  for (const issue of config.knownIssues)
    if (
      issue.genesis === genesis &&
      issue.fingerprint !== undefined &&
      executable.has(issue.checkId)
    )
      checks.add(issue.checkId)

  for (const checkId of checks) {
    const result = core.db
      .select({ payload: observations.payload })
      .from(observations)
      .where(
        and(
          eq(observations.genesis, genesis),
          eq(observations.checkId, checkId),
          eq(observations.orphaned, false),
          sql`${observations.scriptState} IN ('provisional','settled')`,
          sql`json_extract(${observations.payload},'$.kind')='result'`,
        ),
      )
      .orderBy(desc(observations.sequence))
      .limit(1)
      .get()?.payload
    if (result?.kind === "result") report(result)
  }
}

/** Verify pinned evidence against one selected branch before allowing new sends. */
export async function classifyScriptResults(
  core: DatabaseConnection,
  config: Config,
  source: Pick<
    StateSource,
    "genesisHash" | "getBestHead" | "getFinalizedHead" | "headerAt"
  >,
  signal: AbortSignal,
  report?: (frame: ResultFrame) => void,
) {
  const genesis = source.genesisHash
  const best = source.getBestHead()
  const finalized = source.getFinalizedHead()
  const ancestry = new TargetAncestry(best, source, signal)
  const current = () =>
    source.getBestHead().hash === best.hash &&
    source.getFinalizedHead().hash === finalized.hash
  const pending = core.native.query<
    { id: string; checkId: string; number: number; hash: Hex; state: string },
    [Hex, number]
  >(`
    SELECT id,check_id AS checkId,block_number AS number,block_hash AS hash,script_state AS state FROM observations
    WHERE genesis=?1 AND ${activeScript}
      AND (script_state!='provisional' OR block_number<=?2)
    ORDER BY sequence, id LIMIT 64`)
  let batch = pending.all(genesis, finalized.number)
  // The head feed may deliver finality before its compatible best selection.
  if (batch.length && !(await ancestry.contains(finalized))) return false
  while (batch.length && current()) {
    signal.throwIfAborted()
    for (const row of batch) {
      const canonical = await ancestry.contains(row)
      signal.throwIfAborted()
      if (!current()) return false
      const state =
        canonical && row.number > finalized.number ? "provisional" : "settled"
      core.native
        .transaction(() => {
          const update = core.db
            .update(observations)
            .set({ scriptState: state })
            .where(
              and(
                eq(observations.genesis, genesis),
                eq(observations.id, row.id),
              ),
            )
          if (row.state === "pending") {
            const observation = update.returning().get()
            if (observation?.payload.kind !== "result")
              throw new Error("Missing executable observation")
            observation.incidentId = applyIncident(
              core,
              observation.payload,
              null,
            )
            enqueueAlerts(core, config, observation, Date.now(), canonical)
          } else {
            // A branch recheck needs only the new membership, not the stored script output.
            update.run()
          }
          if (canonical) return
          handleResult(
            core,
            config,
            {
              version: PROTOCOL_VERSION,
              kind: "correction",
              id: crypto.randomUUID(),
              genesis,
              block: { hash: best.hash, number: best.number },
              sequence: nextSequence(core, genesis, row.checkId),
              orphanedResultId: row.id,
            },
            Date.now(),
            "settled",
          )
        })
        .immediate()
    }
    await yieldTurn(undefined, { signal })
    batch = pending.all(genesis, finalized.number)
  }
  signal.throwIfAborted()
  if (!current()) return false
  // A prior classification may have committed even if the head changed before reporting.
  if (report) reportLatestScriptResults(core, config, genesis, report)
  return true
}
