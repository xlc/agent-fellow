import { and, eq } from "drizzle-orm"
import type { DatabaseConnection } from "../db/connection.ts"
import type { Observation } from "../db/core-repository.ts"
import { incidents, observations } from "../db/core-schema.ts"
import type { ResultFrame } from "./protocol.ts"

/** Rebuild episodes after the last surviving pass preceding the corrected result.
 * Observation and action references retain their original incident IDs. */
function correctIncidents(core: DatabaseConnection, source: ResultFrame) {
  const { native, db } = core
  const { genesis, checkId, sequence } = source
  const boundary =
    native
      .query<{ sequence: number }, [string, string, number]>(
        `SELECT sequence FROM observations
     WHERE genesis=?1 AND check_id=?2 AND sequence<?3 AND orphaned=0
       AND json_extract(payload,'$.outcome.status')='ok'
     ORDER BY sequence DESC LIMIT 1`,
      )
      .get(genesis, checkId, sequence)?.sequence ?? 0

  native.run(
    `UPDATE incidents SET status='orphaned', resolution=NULL
    WHERE genesis=?1 AND check_id=?2 AND opening IN
      (SELECT id FROM observations WHERE genesis=?1 AND check_id=?2 AND sequence>?3)`,
    [genesis, checkId, boundary],
  )
  const decisive = native.query<
    {
      id: string
      incidentId: string | null
      status: "ok" | "warning" | "error"
    },
    [string, string, number]
  >(`SELECT id,incident_id AS incidentId,json_extract(payload,'$.outcome.status') AS status
    FROM observations WHERE genesis=?1 AND check_id=?2 AND sequence>?3 AND orphaned=0
      AND json_extract(payload,'$.outcome.kind')='evaluated'
    ORDER BY sequence`)
  let open: string | null = null
  for (const row of decisive.iterate(genesis, checkId, boundary)) {
    if (row.status !== "ok") {
      if (!row.incidentId) throw new Error("Violation has no recorded incident")
      open ??= row.incidentId
    } else if (open) {
      db.update(incidents)
        .set({ status: "resolved", resolution: row.id })
        .where(eq(incidents.id, open))
        .run()
      open = null
    }
  }
  if (open)
    db.update(incidents)
      .set({ status: "open", resolution: null })
      .where(eq(incidents.id, open))
      .run()
}

export function applyIncident(
  core: DatabaseConnection,
  observation: Observation,
  corrected: Observation | null,
): string | null {
  if (corrected?.payload.kind === "result") {
    if (corrected.payload.outcome.kind === "evaluated")
      correctIncidents(core, corrected.payload)
    return corrected.incidentId
  }
  const frame = observation.payload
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
    core.db
      .update(incidents)
      .set({ status: "resolved", resolution: frame.id })
      .where(eq(incidents.id, incidentId))
      .run()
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
