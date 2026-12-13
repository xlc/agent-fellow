import { and, eq } from "drizzle-orm"
import type { DatabaseConnection } from "../db/connection.ts"
import type { Observation } from "../db/core-repository.ts"
import { incidents, observations } from "../db/core-schema.ts"
import type { ObservationPayload, ObservationResult } from "./observations.ts"

function resolveOnPass(core: DatabaseConnection, id: string, resultId: string) {
  core.db
    .update(incidents)
    .set({ status: "resolved", resolution: resultId })
    .where(eq(incidents.id, id))
    .run()
}

/** Rebuild episodes after the last surviving pass preceding the corrected result.
 * Observation and action references retain their original incident IDs. */
function correctIncidents(core: DatabaseConnection, source: ObservationResult) {
  const { native, db } = core
  const { genesis, checkId, sequence } = source
  const boundary =
    native
      .query<{ sequence: number }, [string, string, number]>(
        `SELECT sequence FROM observations
     WHERE genesis=?1 AND check_id=?2 AND sequence<?3 AND orphaned=0
       AND script_state IS NOT 'pending'
       AND json_extract(payload,'$.outcome.status')='ok'
     ORDER BY sequence DESC LIMIT 1`,
      )
      .get(genesis, checkId, sequence)?.sequence ?? 0

  // Look up each incident's opening by primary key. Healthy observations need no incident state.
  const reset = native.run(
    `UPDATE incidents SET status='orphaned', resolution=NULL
     WHERE genesis=?1 AND check_id=?2 AND EXISTS (
       SELECT 1 FROM observations WHERE genesis=incidents.genesis AND id=incidents.opening AND sequence>?3
     )`,
    [genesis, checkId, boundary],
  )
  if (!reset.changes) return

  const decisive = native.query<
    {
      id: string
      incidentId: string | null
      status: "ok" | "warning" | "error"
    },
    [string, string, number]
  >(`SELECT id,incident_id AS incidentId,json_extract(payload,'$.outcome.status') AS status
    FROM observations WHERE genesis=?1 AND check_id=?2 AND sequence>?3 AND orphaned=0
      AND script_state IS NOT 'pending'
      AND json_extract(payload,'$.outcome.kind')='evaluated'
    ORDER BY sequence`)
  let open: string | null = null
  for (const row of decisive.iterate(genesis, checkId, boundary)) {
    if (row.status !== "ok") {
      if (!row.incidentId) throw new Error("Violation has no recorded incident")
      open ??= row.incidentId
    } else if (open) {
      resolveOnPass(core, open, row.id)
      open = null
    }
  }
  if (open)
    db.update(incidents)
      .set({ status: "open", resolution: null })
      .where(eq(incidents.id, open))
      .run()
}

function applyIncident(
  core: DatabaseConnection,
  frame: ObservationPayload,
  corrected: Observation | null,
): string | null {
  if (corrected?.payload.kind === "result") {
    if (corrected.payload.outcome.kind === "evaluated")
      correctIncidents(core, corrected.payload)
    return corrected.incidentId
  }
  if (frame.kind !== "result" || frame.outcome.kind !== "evaluated") return null
  const scope = and(
    eq(incidents.genesis, frame.genesis),
    eq(incidents.checkId, frame.checkId),
    eq(incidents.status, "open"),
  )
  let incidentId = core.db
    .select({ id: incidents.id })
    .from(incidents)
    .where(scope)
    .get()?.id
  if (frame.outcome.status === "ok") {
    if (!incidentId) return null
    resolveOnPass(core, incidentId, frame.id)
  } else if (!incidentId) {
    incidentId = crypto.randomUUID()
    core.db
      .insert(incidents)
      .values({
        id: incidentId,
        genesis: frame.genesis,
        checkId: frame.checkId,
        opening: frame.id,
        status: "open",
      })
      .run()
  }
  core.db
    .update(observations)
    .set({ incidentId })
    .where(
      and(
        eq(observations.genesis, frame.genesis),
        eq(observations.id, frame.id),
      ),
    )
    .run()
  return incidentId
}

export function applyObservedIncident(
  core: DatabaseConnection,
  observation: Observation,
  corrected: Observation | null = null,
) {
  observation.incidentId = applyIncident(core, observation.payload, corrected)
}
